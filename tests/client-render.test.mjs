// A settings pane that throws during render shows up as a blank panel with no
// error anywhere — exactly what happened when an effect referenced a callback
// declared further down (temporal dead zone). This harness runs the real client
// component with a minimal hook runtime, so a render-time throw fails the build
// instead of silently blanking the UI. Every page is rendered, because a block
// only runs when its page is selected.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { buildGraphOverview, selectGraphOverview } from '../lib/graph-overview.js'

const registrations = []

function makeElement(type, props, ...children) {
  return { type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } }
}

let hooks = []
let cursor = 0
let effects = []
let dirty = false
let forced = null
let generation = 0

const React = {
  createElement: makeElement,
  Fragment: Symbol('Fragment'),
  useState(initial) {
    const index = cursor++
    // A setter captured by a component from an earlier test must not write into
    // the hook array this test is using: async effects from a previous render can
    // resolve late, and without this the second test renders with the first one's
    // state.
    const generation_ = generation
    if (hooks[index] === undefined) hooks[index] = typeof initial === 'function' ? initial() : initial
    if (forced && forced.index === index) hooks[index] = forced.value
    return [hooks[index], (next) => {
      if (generation_ !== generation) return
      hooks[index] = typeof next === 'function' ? next(hooks[index]) : next
      dirty = true
    }]
  },
  memo: (component) => component,
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  useEffect(fn, deps) { effects.push({ fn, deps, index: cursor++ }) },
  useLayoutEffect() {},
  useRef: (value) => ({ current: value }),
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
}

globalThis.window = {
  __ModuleLoader__: {
    load({ factory }) {
      globalThis.__dshMemuExports = factory((name) => {
        if (name === 'react') return React
        throw new Error(`unexpected require: ${name}`)
      })
    },
  },
  // The overlay listens for its close message and for Escape.
  addEventListener() {},
  removeEventListener() {},
}
// The WebUI button falls back to an in-app overlay when popups are blocked; the
// stub records what got attached so the test can assert the current tab is never
// navigated (that would unload the app and look like a forced refresh).
const appendedNodes = []
globalThis.document = {
  createElement: (tag) => {
    const node = {
      tag,
      style: {},
      attrs: {},
      children: [],
      href: '',
      textContent: '',
      setAttribute(name, value) { node.attrs[name] = value },
      addEventListener() {},
      appendChild(child) { node.children.push(child); return child },
      remove() { node.removed = true },
      click() { node.clicked = true },
    }
    return node
  },
  querySelector: () => null,
  addEventListener() {},
  removeEventListener() {},
  head: { appendChild() {} },
  body: { appendChild(node) { appendedNodes.push(node); return node } },
}

await import('../lib/client.js')

const EMPTY_STATE = {
  engine: { status: 'ready', versions: [], currentVersion: '0.11.0b3', recommendedVersion: '0.11.0b3', installed: true, state: {} },
  settings: { autoInject: 'smart', mustRememberCap: 16, unpinBudgetPerSession: 2 },
  libraries: [],
  archivedLibraries: [],
  memuConfig: { provider: 'openai' },
  summaryConfig: {},
  binding: null,
  privateCount: 0,
  pinnedCount: 0,
  globalCount: 0,
  jobs: [],
}

const RPC_ANSWERS = {
  getState: EMPTY_STATE,
  getSettingsState: EMPTY_STATE,
  getPrompts: { prompts: [
    { key: 'system-guide', title: 'guide', description: '', variables: ['mustRememberCap'], source: 'default', text: 'a', scope: 'private', domain: null },
    { key: 'system-guide.rp', title: 'guide rp', description: '', variables: [], source: 'default', text: 'b', scope: 'private', domain: 'rp' },
    { key: 'global-curator', title: 'curator', description: '', variables: ['input'], source: 'default', text: 'c', scope: 'global', domain: null },
  ] },
  listVersions: { ok: true, versions: [] },
  listBackups: { backups: [] },
  listFolders: { folders: [] },
  listLibraries: { libraries: [] },
  listSessions: { sessions: [] },
  getSidebarState: {
    binding: { sessionId: 'probe-session', libraryId: 'lib-1', useLibrary: true, useGlobal: true, scopeKey: '/proj/demo', domain: 'coding' },
    domain: 'coding',
    folder: { scopeKey: '/proj/demo', useLibrary: true, useGlobal: true },
    effective: { useLibrary: true, useGlobal: true, enabled: true, folder: { scopeKey: '/proj/demo', useLibrary: true, useGlobal: true } },
    private: { items: [], active: 0, pinned: 0, total: 0 },
    global: { items: [], active: 0, total: 0 },
    domains: ['rp', 'coding'],
  },
  jobStatus: null,
}

function fakeCtx({ answers = {}, rpcCalls = [] } = {}) {
  return {
    effect: (fn) => { try { fn() } catch {} },
    locale: { register: () => () => {}, bind: () => (key) => key, get: () => 'zh' },
    connection: {
      rpc: {
        call: async (path, endpoint, payload) => {
          rpcCalls.push({ path, endpoint, payload })
          if (typeof answers[endpoint] === 'function') return answers[endpoint](payload)
          return { ok: true, value: answers[endpoint] ?? RPC_ANSWERS[endpoint] ?? {} }
        },
      },
    },
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {}, ids: [] }) } },
    // The sidebar tab asks for the current conversation through one of these.
    get: (name) => (name === 'uiSession'
      ? { adapter: { current: { getSnapshot: () => ({ key: 'probe-session' }) } } }
      : undefined),
    slots: {
      inject: (_name, callback) => callback(scope),
      register: (spec, component) => { registrations.push({ slot: spec.name, id: spec.id, component }); return () => {} },
    },
    inject: (_deps, callback) => callback({
      // Run the effect body: that is where the tab body registers itself.
      effect: (fn) => { try { fn() } catch {} },
      sidebarRightTabs: { register: () => () => {} },
      get: () => undefined,
    }),
  }
}

const scope = {
  effect: (fn) => { try { fn() } catch {} },
  register: (spec, component) => { registrations.push({ slot: spec.name, id: spec.id, component }); return () => {} },
  inject: (_deps, callback) => callback(scope),
}

async function renderPage(component, props, pageValue, { remount = false } = {}) {
  if (remount) { hooks = []; generation++ }
  effects = []
  cursor = 0
  forced = pageValue === undefined ? null : { index: pageHookIndex, value: pageValue }
  const tree = component(props)
  assert.ok(tree, 'component rendered nothing')
  return { tree, effects }
}

let pageHookIndex = -1

function collectPageHook() {
  // The page state is the only one initialised to the number 0.
  const zeroes = hooks.map((value, index) => (value === 0 ? index : -1)).filter((index) => index >= 0)
  assert.equal(zeroes.length, 1, 'expected exactly one numeric-zero state (the page index)')
  pageHookIndex = zeroes[0]
}

function treeText(node, depth = 0) {
  if (node === null || node === undefined || depth > 400) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((child) => treeText(child, depth + 1)).join(' ')
  // Function components are expanded so their bodies are exercised too — a throw
  // inside Section/Button counts the same as one inside the page.
  if (typeof node.type === 'function') return treeText(node.type(node.props), depth + 1)
  return `${node.props?.className || ''} ${treeText(node.props?.children, depth + 1)}`
}

test('the settings page renders every page instead of a blank panel', async () => {
  const ctx = fakeCtx()
  globalThis.__dshMemuExports.apply(ctx)
  const settings = registrations.find((r) => r.slot === 'settings.section')
  assert.ok(settings?.component, 'settings.section was not registered')

  // First render: state is still null, which is the loading branch.
  const first = await renderPage(settings.component, { ctx, t: (key) => key }, undefined, { remount: true })
  collectPageHook()
  assert.match(treeText(first.tree), /loading|dshm-settings/)

  // Let the mount effects fetch and settle, then render with data. Hooks survive
  // between renders, which is how the fetched state reaches the next pass.
  for (const effect of first.effects) effect.fn()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))

  // 遍历 14 个设置页；help 页由单独用例覆盖。
  for (let page = 0; page < 14; page++) {
    const { tree } = await renderPage(settings.component, { ctx, t: (key) => key }, page)
    const text = treeText(tree)
    assert.match(String(tree.props?.className), /dshm-root/, `page ${page} did not render the shell`)
    // The rail is the nav: every page label has to be there. Counting the shared
    // dshm-nav-item class instead would also pick up the in-page tab strips (memory
    // backend, prompt scope, browser view), which use the same widget on purpose.
    const NAV = ['pageOverview', 'pageConnection', 'pageSettings', 'pageFolders', 'pageLibraries', 'pageBrowser', 'pageGlobal', 'pagePrompts', 'pageStats', 'pageMemories', 'pageGraph', 'pageLogs', 'pageLexicon', 'pageDiagnostics']
    assert.ok(NAV.every((key) => text.includes(key)), `page ${page} lost a nav entry`)
    assert.equal((text.match(/dshm-nav-ind/g) || []).length, 1, `page ${page} lost or duplicated its rail indicator`)
    assert.match(text, /dshm-page/, `page ${page} lost the content pane`)
    // Passing a labels map where an id was expected stringifies to this, which is
    // exactly how the sidebar domain picker broke.
    assert.ok(!text.includes('[object Object]'), `page ${page} rendered an object as text`)
  }
})

test('engine installation settings live on the engine page with rolling mirrors enabled by default', async () => {
  const ctx = fakeCtx()
  globalThis.__dshMemuExports.apply(ctx)
  const settings = registrations.filter(row => row.slot === 'settings.section').pop()
  const props = { ctx, t: key => key }
  const first = await renderPage(settings.component, props, undefined, { remount: true })
  collectPageHook()
  for (const effect of first.effects) effect.fn()
  await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 0))

  const controls = []
  walkNodes((await renderPage(settings.component, props, 0)).tree, node => {
    if (node.props?.['aria-label']) controls.push(node)
  })
  assert.equal(controls.filter(node => node.props['aria-label'] === 'memoryMode').length, 0, 'memoryMode is a legacy migration key, not a control')
  assert.ok(!treeText((await renderPage(settings.component, props, 2)).tree).includes('memoryMode'), 'memoryMode must not remain on memory settings')
  for (const removed of ['autoInstall', 'pipIndexes', 'engineSource', 'engineUvMirror', 'enginePythonMirror', 'engineAllowUnpinned']) {
    assert.equal(controls.filter(node => node.props['aria-label'] === removed).length, 0, `${removed} should be removed from engine page`)
  }
  await new Promise(resolve => setTimeout(resolve, 300))
})

test('session, integration and policy settings stay in separate sibling sections', async (t) => {
  const { nodes } = await renderVectorSettings(t, {}, {}, 2)
  const sections = nodes.filter(node => node.type?.name === 'Section')
  assert.equal(nodes.some(node => node.props?.className === 'dshm-settings-advanced'), false,
    'engineering settings must render directly in the settings page without a collapsible wrapper')
  assert.equal(nodes.some(node => node.props?.className === 'dshm-settings-advanced-summary'), false,
    'engineering settings must not expose a collapse control')
  const groups = [
    ['settingsGroupSession', ['newSessionPrompt', 'newSessionDefault', 'sidebarSettings']],
    ['settingsGroupIntegration', ['inboundToolNames']],
    ['activeMemoryPolicy', ['activeMemoryMinScore', 'activeMemoryStarvationMinutes', 'activeMemoryCooldownMinutes', 'activeMemoryRecallCooldownMinutes']],
    ['policyReadonly', ['unpinBudgetPerSession', 'unpinCooldownMinutes']],
  ]
  for (const [title, labels] of groups) {
    const matches = sections.filter(node => node.props.title === title)
    assert.equal(matches.length, 1, title)
    const grid = matches[0].props.children
    assert.equal(grid.props.className, 'dshm-settings-grid')
    assert.deepEqual(grid.props.children.map(row => row.props.label), labels, `${title} contains only its own fields`)
  }
  for (const section of sections) {
    const grid = section.props.children
    if (grid?.props?.className !== 'dshm-settings-grid') continue
    assert.ok(!grid.props.children.some(row => row?.type?.name === 'Section'), `${section.props.title} nests another settings section`)
  }
})

test('entity reviews live on MemU memories, not diagnostics, and graph entry stays available', () => {
  const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const memories = src.slice(src.indexOf('const memoriesBlock ='), src.indexOf('const graphBlock ='))
  const graph = src.slice(src.indexOf('const graphBlock ='), src.indexOf('const lexiconBlock ='))
  const diagnostics = src.slice(src.indexOf('const diagRuntimeSection ='), src.indexOf('const pageBlocks ='))
  assert.match(memories, /EntityMergeReviewPanel/)
  assert.doesNotMatch(diagnostics, /diagMerge|entityMergeCandidates|data-entity-merge-candidate/)
  assert.match(graph, /openGraphStudio/)
})

async function graphStudioHarness(call, libraries) {
  const ctx = fakeCtx()
  globalThis.__dshMemuExports.apply(ctx)
  const settings = registrations.filter(row => row.slot === 'settings.section').pop()
  const shell = await withHash('#/settings/graph', async () => {
    const props = { ctx, t: key => key, standalone: true }
    const first = await renderPage(settings.component, props, undefined, { remount: true })
    for (const effect of first.effects) effect.fn()
    await new Promise(resolve => setTimeout(resolve, 0))
    return (await renderPage(settings.component, props)).tree
  })
  let studio
  walkNodes(shell, node => { if (node.type?.name === 'GraphStudioPanel') { studio = node; return false } })
  assert.ok(studio, 'graph studio not found')
  const props = { ...studio.props, t: key => key, call, libraries }
  const previous = new Map()
  const pick = (tree, predicate) => {
    const found = []
    const visit = node => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) { node.forEach(visit); return }
      if (predicate(node)) found.push(node)
      if (typeof node.type !== 'function') visit(node.props?.children)
    }
    visit(tree)
    return found
  }
  let first = true
  const render = async (flush = false) => {
    let view = await renderPage(studio.type, props, undefined, { remount: first })
    first = false
    if (flush) {
      for (const effect of view.effects) {
        const old = previous.get(effect.index)
        if (old && effect.deps?.length === old.deps?.length && effect.deps?.every((value, i) => Object.is(value, old.deps[i]))) continue
        old?.cleanup?.()
        previous.set(effect.index, { deps: effect.deps, cleanup: effect.fn() })
      }
      await new Promise(resolve => setTimeout(resolve, 0))
      view = await renderPage(studio.type, props)
    }
    return view.tree
  }
  return { render, pick, close: () => { for (const value of previous.values()) value.cleanup?.() } }
}

test('graph studio renders an isolated memory without an empty-edge overlay', async () => {
  const model = buildGraphOverview({ nodes: [{ id: 'mem-only', title: 'Isolated memory', kind: 'memory' }], edges: [] })
  const view = await graphStudioHarness(async (endpoint, payload) => endpoint === 'getGraph' ? selectGraphOverview(model, payload) : {}, [{ id: 'lib-isolated', name: 'Isolated' }])
  try {
    const tree = await view.render(true)
    const canvas = view.pick(tree, node => node.type?.name === 'GraphCanvas')[0]
    assert.deepEqual(canvas.props.graph.nodes.map(node => node.id), ['mem-only'])
    assert.equal(view.pick(tree, node => String(node.props?.className || '').split(' ').includes('dshm-gs-empty')).length, 0)
  } finally { view.close() }
})

test('graph studio pages all libraries and filters custom domains without merging identities', async () => {
  const libraries = [{ id: 'lib-a', name: 'A' }, { id: 'lib-b', name: 'B' }], calls = []
  const call = async (endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'getMemory') return { entry: { title: 'B editable', content: 'B full body' } }
    if (endpoint !== 'getGraph') return { items: [] }
    const domain = payload.libraryId === 'lib-a' ? 'coding' : 'project:travel'
    const memories = Array.from({ length: payload.libraryId === 'lib-a' ? 201 : 1 }, (_, i) => ({
      id: i ? 'mem-' + i : 'mem-shared', title: payload.libraryId + '-memory-' + i, kind: 'memory', domain,
    }))
    const nodes = payload.domain && payload.domain !== domain ? [] : [...memories, { id: 'ent-shared', title: payload.libraryId + '-person', kind: 'person' }]
    if (Object.hasOwn(payload, 'includeOrphans')) return selectGraphOverview(buildGraphOverview({ nodes, edges: [] }, { revision: 'r1' }), payload)
    const offset = payload.offset || 0, next = offset + 200
    return { nodes: nodes.slice(offset, next), edges: !offset && nodes.length ? [{ from: 'mem-shared', to: 'ent-shared', kind: 'person' }] : [],
      nextOffset: next < nodes.length ? next : null, domains: ['coding', 'project:travel'] }
  }
  const view = await graphStudioHarness(call, libraries)
  try {
    let tree = await view.render(true)
    view.pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'currentLibrary')[0].props.onChange({ target: { value: '__global__' } })
    tree = await view.render(true)
    const canvas = () => view.pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.graph
    assert.equal(canvas().nodes.length, 204)
    assert.equal(canvas().nodes.filter(node => node.kind === 'person').length, 2)
    assert.equal(new Set(canvas().nodes.map(node => node.id)).size, 204)
    assert.equal(canvas().edges.length, 2)
    for (const edge of canvas().edges) assert.equal(canvas().nodes.find(node => node.id === edge.from).libraryId, canvas().nodes.find(node => node.id === edge.to).libraryId)
    assert.ok(calls.some(row => row.payload.libraryId === 'lib-a' && row.payload.offset === 200))
    view.pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'gsDomain')[0].props.onChange({ target: { value: '  PROJECT:travel  ' } })
    tree = await view.render(true)
    assert.equal(canvas().nodes.length, 2)
    assert.ok(canvas().nodes.every(node => node.libraryId === 'lib-b'))
    assert.ok(calls.some(row => row.payload.domain === 'project:travel'))
    view.pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'gsDomain')[0].props.onChange({ target: { value: 'project:travel' } })
    tree = await view.render(true)
    assert.equal(canvas().nodes.length, 2, 'equivalent domain input must not clear the graph')
    view.pick(tree, node => node.type === 'button' && node.props.children === 'gsManage')[0].props.onClick()
    tree = await view.render(true)
    assert.equal(view.pick(tree, node => String(node.props?.className || '').split(' ').includes('dshm-gs-mgr-row')).length, 2,
      'merged management opens all libraries with the same domain filter')
    view.pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'gsManagerScope')[0].props.onChange({ target: { value: 'lib-b' } })
    tree = await view.render(true)
    const rows = view.pick(tree, node => String(node.props?.className || '').split(' ').includes('dshm-gs-mgr-row'))
    assert.equal(rows.length, 2, 'management uses the same domain filter')
    rows.find(row => treeText(row).includes('lib-b-memory-0')).props.onClick()
    tree = await view.render()
    view.pick(tree, node => node.type === 'button' && node.props['aria-label'] === 'gsEditNode')[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(calls.find(row => row.endpoint === 'getMemory').payload, { libraryId: 'lib-b', id: 'mem-shared' })
    tree = await view.render()
    view.pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'gsDomain')[0].props.onChange({ target: { value: '' } })
    tree = await view.render(true)
    assert.equal(canvas().nodes.length, 0, 'the hidden canvas waits until its view is opened')
    view.pick(tree, node => node.type === 'button' && node.props.children === 'graphView')[0].props.onClick()
    tree = await view.render(true)
    assert.equal(canvas().nodes.length, 204)
  } finally { view.close() }
})

test('the whole-workspace graph sends its domain filter to the global endpoint', async () => {
  const calls = []
  const call = async (endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint !== 'getGraph') return { items: [] }
    const wanted = 'project:travel'
    const hit = !payload.domain || payload.domain === wanted
    return {
      scope: 'global',
      nodes: hit ? [{ id: 'mem-g-1', title: 'global memory', kind: 'global', domain: 'project:travel' }] : [],
      edges: [],
      domains: ['general', 'project:travel'],
    }
  }
  // 没有私有库时面板落在全局图：这条路径走的是 getGlobalGraph，不是逐库合并。
  const view = await graphStudioHarness(call, [])
  try {
    let tree = await view.render(true)
    view.pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'gsDomain')[0]
      .props.onChange({ target: { value: 'project:travel' } })
    tree = await view.render(true)
    const asked = calls.filter(row => row.endpoint === 'getGraph')
    const last = asked[asked.length - 1]
    assert.equal(last.payload.scope, 'global', 'the panel stayed on the global graph')
    assert.equal(last.payload.domain, 'project:travel', 'the global branch forwards the domain filter')
    const datalist = view.pick(tree, node => node.type === 'datalist' && node.props?.id === 'dshm-graph-domains')[0]
    const options = []
    const visit = (value) => {
      if (Array.isArray(value)) { value.forEach(visit); return }
      if (value && value.type === 'option') options.push(String(value.props?.value ?? ''))
    }
    if (datalist) visit([].concat(datalist.props?.children ?? []))
    assert.deepEqual(options, ['rp', 'coding', 'general', 'mixed', 'project:travel'].sort(),
      'the datalist keeps every domain the server reported, not only the filtered one')
  } finally { view.close() }
})

test('graph studio surfaces failed libraries and retains successful results', async () => {  const call = async (endpoint, payload) => {
    if (endpoint !== 'getGraph') return { items: [] }
    if (payload.libraryId === 'lib-denied') throw new Error('forbidden')
    return { nodes: [{ id: 'mem-ok', title: 'visible', kind: 'memory' }], edges: [], nextOffset: null }
  }
  const view = await graphStudioHarness(call, [{ id: 'lib-ok', name: 'OK' }, { id: 'lib-denied', name: 'Denied library' }])
  try {
    let tree = await view.render(true)
    view.pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'currentLibrary')[0].props.onChange({ target: { value: '__global__' } })
    tree = await view.render(true)
    assert.equal(view.pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.graph.nodes.length, 1)
    assert.match(treeText(view.pick(tree, node => node.props?.role === 'alert')[0]), /gsLoadPartial.*Denied library/)
  } finally { view.close() }
})

test('the immersive graph shell stays with the standalone WebUI', async () => {
  // 点「关系图谱」把宿主页面的导航条掰成 158px 竖排，是 is-graph-wide 没分外壳造成的：
  // 那套样式是为独立 WebUI 的全屏画布写的，宿主设置页只需要普通横排导航 + 一个入口按钮。
  const ctx = fakeCtx()
  globalThis.__dshMemuExports.apply(ctx)
  const settings = registrations.filter((r) => r.slot === 'settings.section').pop()
  assert.ok(settings?.component, 'settings.section was not registered')
  const GRAPH_PAGE = 10

  // The standalone shell resolves its page from the hash, so there is no
  // numeric-zero page state to force on; the host shell has one.
  const shell = async (props, { fromHash = false } = {}) => {
    const first = await renderPage(settings.component, props, undefined, { remount: true })
    if (!fromHash) collectPageHook()
    for (const effect of first.effects) effect.fn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    return (await renderPage(settings.component, props, fromHash ? undefined : GRAPH_PAGE)).tree
  }

  const inHost = await shell({ ctx, t: (key) => key })
  assert.match(String(inHost.props?.className), /dshm-root/, 'the host graph page lost its shell')
  assert.ok(!/is-graph-wide/.test(String(inHost.props?.className)),
    `the host settings page must keep its horizontal rail, saw "${inHost.props?.className}"`)
  const buttons = []
  walkNodes(inHost, (node) => { if (node.type === 'button' && node.props?.children === 'openGraphStudio') buttons.push(node) })
  assert.equal(buttons.length, 1, 'the host graph page should offer exactly one entry into the studio')
  assert.equal(typeof buttons[0].props.onClick, 'function', 'the entry button has no handler')

  const inWebUi = await withHash('#/settings/graph', () => shell({ ctx, t: (key) => key, standalone: true }, { fromHash: true }))
  assert.match(String(inWebUi.props?.className), /is-graph-wide/, 'the standalone graph page lost its immersive shell')
})

test('the manual consolidation button rides the sidebar channel, not a new RPC', async () => {
  // 「立即整理」刻意不新增方法：它查 listSessions 的库绑定，再对每个绑定会话调用
  // 侧边栏同一个 generatePrivate。多一个只给 UI 用的整理方法，就等于多一条模型也能
  // 调用的写路径。
  const rpcCalls = []
  const ctx = fakeCtx({
    rpcCalls,
    answers: {
      getState: { ...RPC_ANSWERS.getState, libraries: [{ id: 'lib-1', name: 'L1', privateCount: 3, pinnedCount: 0, boundSessions: 2 }] },
      getSettingsState: { ...RPC_ANSWERS.getSettingsState, libraries: [{ id: 'lib-1', name: 'L1', privateCount: 3, pinnedCount: 0, boundSessions: 2 }] },
      listSessions: { sessions: [
        { id: 's1', libraryId: 'lib-1' }, { id: 's2', libraryId: 'lib-1' }, { id: 's3', libraryId: 'lib-2' },
      ] },
      generatePrivate: { ok: true },
    },
  })
  globalThis.__dshMemuExports.apply(ctx)
  const settings = registrations.filter((r) => r.slot === 'settings.section').pop()
  const props = { ctx, t: (key) => key }
  const LIBRARIES_PAGE = 4
  const render = async (page, remount = false) => renderPage(settings.component, props, page, { remount })
  const first = await render(undefined, true)
  collectPageHook()
  for (const effect of first.effects) effect.fn()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const second = await render(LIBRARIES_PAGE)
  for (const effect of second.effects) effect.fn()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const tree = (await render(LIBRARIES_PAGE)).tree

  const buttons = []
  walkNodes(tree, (node) => { if (node.type === 'button' && node.props?.children === 'consolidateNow') buttons.push(node) })
  assert.equal(buttons.length, 1, 'the library row lost its 立即整理 button')
  rpcCalls.length = 0
  await buttons[0].props.onClick()
  assert.deepEqual(rpcCalls, [], 'the first click must only arm the confirmation')
  const armed = []
  walkNodes((await render(LIBRARIES_PAGE)).tree, (node) => { if (node.type === 'button' && node.props?.children === 'confirmAction') armed.push(node) })
  assert.equal(armed.length, 1, 'the arming state did not reach the button label')
  await armed[0].props.onClick()
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(rpcCalls.map((c) => [c.endpoint, c.payload]), [
    ['listSessions', { limit: 200 }],
    ['generatePrivate', { sessionId: 's1' }],
    ['generatePrivate', { sessionId: 's2' }],
  ], 'consolidation must hit only the sessions bound to that library')
})

// The standalone shell reads `window.location.hash` to pick its page and rewrites
// it as the user navigates, which the host-side fixture never provides.
async function withHash(hash, run) {
  const original = globalThis.window.location
  const originalHistory = globalThis.window.history
  globalThis.window.location = { ...original, hash }
  globalThis.window.history = { ...originalHistory, replaceState: () => {} }
  try { return await run() } finally {
    globalThis.window.location = original
    globalThis.window.history = originalHistory
  }
}

test('the sidebar tab renders with the two-layer header', async () => {
  const ctx = fakeCtx()
  const tab = registrations.find((r) => r.slot === 'sidebar.right.pane.tab')
  assert.ok(tab?.component, 'sidebar.right.pane.tab was not registered')

  // The registered body is a thin wrapper around MemoryTab; hooks only run in the
  // inner component, so unwrap it before rendering.
  const props = { ctx, t: (key) => key, sessionId: 'probe-session' }
  const wrapper = tab.component(props)
  const component = typeof wrapper.type === 'function' ? wrapper.type : tab.component
  const innerProps = typeof wrapper.type === 'function' ? wrapper.props : props

  hooks = []
  pageHookIndex = -1
  const first = await renderPage(component, innerProps, undefined, { remount: true })
  assert.ok(first.tree, 'sidebar tab rendered nothing')

  // Feed the fetched state back in, the same way the host would.
  for (const effect of first.effects) effect.fn()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))

  const { tree } = await renderPage(component, innerProps)
  const text = treeText(tree)
  assert.match(text, /layerFolder|layerConversation|noBinding|loading/, 'sidebar lost its two-layer header')
  assert.ok(!text.includes('[object Object]'), 'sidebar rendered an object as text')
  // The domain picker lists ids, translated through the label map.
  assert.match(text, /dmCoding/, 'domain picker did not render its options')
  const rows = []
  walkNodes(tree, node => { if (node.props?.className === 'dshm-session-switch') rows.push(node) })
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.equal(row.type, 'div', 'the row must not be a native label that activates its switch')
    assert.equal(row.props.onClick, undefined)
    assert.equal(row.props.children[0].type, 'span')
    const toggle = row.props.children[1]
    const button = toggle.type(toggle.props)
    assert.equal(button.type, 'button')
    assert.equal(button.props.role, 'switch')
    assert.ok(button.props['aria-label'])
  }
})

test('diagnostic observations show their full metadata without empty context or failure retry advice', () => {
  const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const technical = source.slice(source.indexOf('      const diagTechnical ='), source.indexOf('      const downloadDiagnosticReport ='))
  const row = source.slice(source.indexOf('      const diagEventRow ='), source.indexOf('      const diagFilters ='))
  const render = new Function('h', 'Button', 'Tag', 'S', 'diagTone', 'diagLevelLabel', 't', 'diagLayerNames', 'diagMuted', 'diagBusy',
    technical + row + '\nreturn diagEventRow')(
    makeElement, 'button', 'span', { item: {}, muted: {}, ghost: {} }, () => undefined, level => level, key => key, { plugin: 'plugin' }, {}, false,
  )
  const entry = { id: 'event-1', level: 'info', scope: 'token-budget', code: 'MEMU_TOKEN_BUDGET', message: 'Memory token budget observation',
    layer: 'plugin', context: {}, source: 'injection-turn', operation: 'accounting', at: '2026-12-01T08:00:00Z',
    retry: { retryable: false, afterMs: null }, versions: { plugin: '1.4.6' }, detail: { estimated: 925 }, lastAtMs: 10 }
  const tree = render(entry)
  const text = treeText(tree)
  assert.ok(text.includes('diagReportComponent'))
  assert.ok(!text.includes('diagReportLayer'))
  assert.ok(!text.includes('diagReportRetryManual'))
  const details = []
  walkNodes(tree, node => { if (node.type === 'details') details.push(node) })
  assert.equal(details.length, 1, 'empty context does not render a meaningless {} section')
  const complete = details[0].props.children[1].props.children
  for (const value of ['injection-turn', 'accounting', '1.4.6', 'estimated', '925', 'event-1']) assert.ok(complete.includes(value), value)
  assert.ok(!complete.includes('lastAtMs'))
  const failure = treeText(render({ ...entry, level: 'error', error: { code: 'ENOENT', stack: 'at index.js:1:2' }, context: { turn: 3 } }))
  assert.ok(failure.includes('diagReportLayer'))
  assert.ok(failure.includes('diagReportRetryManual'))
  assert.ok(failure.includes('ENOENT') && failure.includes('index.js:1:2'))
})

test('sidebar folder labels and tooltips omit full paths on either platform', async () => {
  const scopes = ['C:\\Users\\PortOwner\\private\\ProjectLeaf', 'c:/users/PORTOWNER/private/ProjectLeaf', '/home/PortOwner/private/ProjectLeaf', '\\\\server\\PortOwner\\private\\ProjectLeaf']
  for (const scopeKey of scopes) {
    const answer = structuredClone(RPC_ANSWERS.getSidebarState)
    answer.binding.scopeKey = scopeKey
    answer.folder.scopeKey = scopeKey
    answer.effective.folder.scopeKey = scopeKey
    const ctx = fakeCtx({ answers: { getSidebarState: answer } })
    globalThis.__dshMemuExports.apply(ctx)
    const tab = registrations.filter(item => item.slot === 'sidebar.right.pane.tab').at(-1)
    const wrapper = tab.component({ ctx, t: key => key, sessionId: 'probe-session' })
    const first = await renderPage(wrapper.type, wrapper.props, undefined, { remount: true })
    for (const effect of first.effects) effect.fn()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
    const { tree } = await renderPage(wrapper.type, wrapper.props)
    const displayed = [], titles = []
    const visit = node => {
      if (node === null || node === undefined || typeof node === 'boolean') return
      if (typeof node === 'string' || typeof node === 'number') { displayed.push(String(node)); return }
      if (Array.isArray(node)) { node.forEach(visit); return }
      if (typeof node.type === 'function') { visit(node.type(node.props)); return }
      if (typeof node.props?.title === 'string') titles.push(node.props.title)
      visit(node.props?.children)
    }
    visit(tree)
    assert.ok(displayed.includes('ProjectLeaf'), 'the real sidebar renders the folder basename, not a loading placeholder')
    assert.ok(titles.length > 0, 'the test traverses tooltip titles as well as visible text')
    for (const value of [...displayed, ...titles]) {
      const normalized = value.replaceAll('\\', '/').toLowerCase()
      assert.ok(!normalized.includes('portowner'), `parent directory leaked for ${scopeKey}: ${value}`)
      assert.ok(!normalized.includes(scopeKey.replaceAll('\\', '/').toLowerCase()), `full scope leaked: ${value}`)
      assert.ok(!path.win32.isAbsolute(value) && !path.posix.isAbsolute(value), `absolute display path: ${value}`)
    }
  }
})

test('the sidebar context-scope card cannot be flex-shrunk and keeps a two-column field grid', () => {
  const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.match(src, /className: 'dshm-tab-body'/, 'the sidebar body needs its non-shrinking class')
  assert.match(src, /\.dshm-tab-body>\*\{flex-shrink:0\}/, 'sidebar sections must scroll instead of shrinking')
  assert.match(src, /\.dshm-scope\{width:100%;margin:0 0 10px;[^}]*flex-shrink:0/, 'the scope card must span the sidebar content width and not collapse')
  assert.match(src, /\.dshm-scope-form\{[^}]*grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/, 'four scope fields must wrap into two readable columns')
})

test('the sidebar scope form follows its saved conversation context and refreshes after saving', async () => {
  const answer = structuredClone(RPC_ANSWERS.getSidebarState)
  answer.binding.memoryContext = { characterId: 'role-a', worldId: 'shared-world' }
  const ctx = fakeCtx({ answers: { getSidebarState: answer } })
  globalThis.__dshMemuExports.apply(ctx)
  const tab = registrations.filter(item => item.slot === 'sidebar.right.pane.tab').at(-1)
  const wrapper = tab.component({ ctx, t: key => key, sessionId: 'probe-session' })
  const first = await renderPage(wrapper.type, wrapper.props, undefined, { remount: true })
  for (const effect of first.effects) effect.fn()
  await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 0))
  const readScope = async () => {
    const view = await renderPage(wrapper.type, wrapper.props)
    let scope
    walkNodes(view.tree, node => {
      if (node.type?.name !== 'ContextScope') return
      scope = node
      return false
    })
    assert.ok(scope, 'the real sidebar must contain the scope form')
    return scope
  }
  const a = await readScope()
  assert.equal(typeof a.props.onChanged, 'function', 'saving the scope must refresh this sidebar immediately')
  assert.equal(a.props.key, JSON.stringify(['probe-session', answer.binding.memoryContext]))
  answer.binding.memoryContext = { characterId: 'role-b', worldId: 'shared-world' }
  await a.props.onChanged()
  const b = await readScope()
  assert.equal(b.props.binding.memoryContext.characterId, 'role-b')
  assert.notEqual(b.props.key, a.props.key, 'uncontrolled inputs must remount when the persisted context changes')
})

function contextScopeHarness({ binding = { libraryId: 'lib-1', memoryContext: {} }, call, onChanged = async () => {} } = {}) {
  const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const definition = source.slice(source.indexOf('    function ContextScope('), source.indexOf('    function SessionActionsPanel('))
  const cleanups = [], notices = [], notifications = []
  const runtime = {
    useState: value => [value, next => notices.push(next)],
    useRef: value => ({ current: value }),
    useEffect: fn => { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
  }
  const Component = new Function('React', 'h', 'Button', 'notifyMemoryWrite', 'FormData', definition + '\nreturn ContextScope')(
    runtime, makeElement, 'button', (...args) => notifications.push(args), class { constructor(values) { this.get = key => values[key] } },
  )
  const tree = Component({ binding, sessionId: 'scope-session', call, onChanged, t: key => key })
  let form
  walkNodes(tree, node => { if (node.type === 'form') form = node })
  return { notices, notifications, unmount: () => cleanups.forEach(fn => fn()),
    submit: values => form.props.onSubmit({ preventDefault() {}, currentTarget: values }) }
}

test('scope saves verify the returned context and preserve fields not shown by the form', async () => {
  const calls = [], order = []
  const memoryContext = { characterId: 'role-a', speakerId: 'human', knownBy: ['role-a'], occurredAt: '2026-12-01T08:00:00.000Z' }
  const form = contextScopeHarness({ binding: { libraryId: 'lib-1', memoryContext, sceneTime: '2026-12-01T08:00:00.000Z' },
    call: async (method, payload) => { calls.push({ method, payload }); return { memoryContext: payload.context } },
    onChanged: async () => order.push('refresh'),
  })
  await form.submit({ characterId: ' role-b ', worldId: 'story' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'setMemoryContext')
  assert.deepEqual(calls[0].payload, { sessionId: 'scope-session',
    context: { ...memoryContext, channelId: '', characterId: 'role-b', worldId: 'story', branchId: '' }, sceneTime: '2026-12-01T08:00:00.000Z' })
  assert.deepEqual(order, ['refresh'])
  assert.deepEqual(form.notifications, [['context', 'lib-1']])
  assert.equal(form.notices.at(-1), 'saved')
})

test('scope save mismatches and failed refreshes never report success', async () => {
  for (const mismatched of [true, false]) {
    const form = contextScopeHarness({
      call: async (_method, payload) => ({ memoryContext: mismatched ? { characterId: 'role-a' } : payload.context }),
      onChanged: async () => false,
    })
    await form.submit({ characterId: 'role-b' })
    assert.ok(!form.notices.includes('saved'), 'an acknowledged request alone does not prove the scope was applied')
    assert.ok(form.notices.some(value => value === 'contextNotApplied' || value === 'contextRefreshFailed'))
  }
})

test('an unmounted scope form cannot refresh another conversation or publish late feedback', async () => {
  for (const failed of [false, true]) {
    let resolve, reject, refreshed = 0
    const reply = new Promise((yes, no) => { resolve = yes; reject = no })
    const form = contextScopeHarness({ call: () => reply, onChanged: async () => { refreshed++ } })
    const pending = form.submit({ characterId: 'role-a' })
    form.unmount()
    const before = form.notices.slice()
    if (failed) reject(new Error('old session failure'))
    else resolve({ memoryContext: { characterId: 'role-a' } })
    await pending
    assert.equal(refreshed, 0)
    assert.deepEqual(form.notices, before)
  }
})

test('consolidation alerts keep identity separate from actions when expanded', async () => {
  const ctx = fakeCtx()
  globalThis.__dshMemuExports.apply(ctx)
  const tab = registrations.filter((r) => r.slot === 'sidebar.right.pane.tab').pop()
  const wrapped = tab.component({ ctx, t: (key) => key, sessionId: 'probe-session' })
  const first = await renderPage(wrapped.type, wrapped.props, undefined, { remount: true })
  for (const effect of first.effects) effect.fn()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const sidebar = (await renderPage(wrapped.type, wrapped.props)).tree
  let alerts
  walkNodes(sidebar, (node) => {
    if (node.type?.name === 'ConsolidationAlerts') { alerts = node.type; return false }
  })
  assert.ok(alerts)
  const failure = { id: 'failure', sessionId: 's1', sessionTitle: 'A long conversation title', message: 'An unbroken failure message'.repeat(12), at: '2026-11-17T16:59:33Z' }
  const success = { ...failure, id: 'success', message: 'done' }
  const jumps = []
  let cleared = 0
  const props = { feed: { failures: [failure], successes: [success] }, t: (key) => key, onJump: row => jumps.push(row.id), onClear: () => cleared++ }
  const nodes = (tree, className) => {
    const found = []
    walkNodes(tree, node => { if (node.props?.className === className) found.push(node) })
    return found
  }
  let tree = (await renderPage(alerts, props, undefined, { remount: true })).tree
  assert.equal(nodes(tree, 'dshm-consolidation-row').length, 1)
  nodes(tree, 'dshm-consolidation-head')[0].props.onClick()
  tree = (await renderPage(alerts, props)).tree
  assert.equal(nodes(tree, 'dshm-consolidation-column').length, 2)
  const rows = nodes(tree, 'dshm-consolidation-row')
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.equal(row.props.children[0].props.className, 'dshm-consolidation-identity')
    assert.equal(row.props.children[1].props.className, 'dshm-consolidation-meta')
    assert.equal(nodes(row, 'dshm-consolidation-label')[0].props.title, failure.sessionTitle)
    assert.equal(nodes(row, 'dshm-consolidation-time').length, 1)
  }
  const buttons = []
  walkNodes(tree, node => { if (node.type === 'button') buttons.push(node) })
  buttons.find(node => node.props.title === 'consolidateJumpHint').props.onClick()
  buttons.find(node => node.props.title === 'consolidateClearHint').props.onClick()
  assert.deepEqual(jumps, ['failure'])
  assert.equal(cleared, 1)
  assert.ok(!treeText(tree).includes('consolidateStarted'))
})

test('sidebar entity reminder opens the selected library memory page and can be snoozed', async () => {
  const rpcCalls = [], opened = []
  const savedOpen = globalThis.window.open
  globalThis.window.location = { href: 'http://host/app' }
  globalThis.window.open = url => { opened.push(String(url)); return { focus() {} } }
  const ctx = fakeCtx({ rpcCalls, answers: {
    listEntityMergeReviews: payload => ({ ok: true, value: {
      items: [{ sourceId: 'entity-a', targetId: 'entity-b', reviewToken: 'a'.repeat(64) }],
      total: 8, totalExact: false,
    } }),
  } })
  try {
    globalThis.__dshMemuExports.apply(ctx)
    const tab = registrations.filter(row => row.slot === 'sidebar.right.pane.tab').at(-1)
    const element = tab.component({ ctx, t: key => key, sessionId: 'probe-session' })
    const first = await renderPage(element.type, element.props, undefined, { remount: true })
    for (const effect of first.effects) effect.fn()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
    let tree = (await renderPage(element.type, element.props)).tree
    const buttons = () => {
      const found = []
      walkNodes(tree, node => { if (node.type === 'button') found.push(node) })
      return found
    }
    const reminders = []
    walkNodes(tree, node => { if (node.type === 'section' && node.props?.role === 'status') reminders.push(node) })
    assert.equal(reminders.length, 1)
    assert.equal(reminders[0].props.style.borderLeftWidth, 4, 'the reminder keeps the 1.6.3 warning stripe')
    assert.ok(reminders[0].props.style.border.includes('1px solid'), 'the reminder keeps the 1.6.3 warning border')
    const review = rpcCalls.find(row => row.endpoint === 'listEntityMergeReviews')
    assert.deepEqual(review.payload, { libraryId: 'lib-1', sessionId: 'probe-session', limit: 1, reviewState: 'human' })
    assert.ok(treeText(tree).includes('entityReviewSidebarTitle'), 'the unresolved-candidate reminder is visible')
    buttons().find(node => node.props.children === 'entityReviewSidebarOpen').props.onClick()
    assert.equal(opened.length, 1)
    assert.ok(opened[0].includes('libraryId=lib-1') && opened[0].endsWith('#/settings/memories'),
      'the reminder opens the WebUI memory page for the bound library, not diagnostics')
    buttons().find(node => node.props.children === 'entityReviewSidebarLater').props.onClick()
    tree = (await renderPage(element.type, element.props)).tree
    assert.ok(!treeText(tree).includes('entityReviewSidebarTitle'), 'Later hides this unchanged candidate set')
  } finally {
    globalThis.window.open = savedOpen
  }
})

test('consolidation alert keeps two columns and wraps its controls', () => {
  const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  // 契约：侧栏里始终是失败/成功两列（用户明确要求两列更好扫读）。
  // 早先用 auto-fit+minmax(240px) 在窄侧栏里会退化成单列，那正是被投诉的“并成一列”。
  assert.match(src, /\.dshm-consolidation-columns\{[^}]*grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/)
  assert.match(src, /\.dshm-consolidation-meta\{[^}]*flex-wrap:wrap/)
  assert.match(src, /\.dshm-consolidation-column-head\{[^}]*flex-wrap:wrap/)
  assert.match(src, /\.dshm-consolidation-label\{[^}]*text-overflow:ellipsis/)
  assert.doesNotMatch(src, /\.dshm-consolidation-row\{[^}]*overflow:hidden/)
})

test('sidebar skips entity reviews when private memory is disabled by the conversation or folder', async () => {
  for (const mode of ['conversation', 'folder', 'legacy-folder']) {
    const rpcCalls = []
    const sidebar = structuredClone(RPC_ANSWERS.getSidebarState)
    sidebar.effective.useLibrary = false
    if (mode === 'conversation') sidebar.binding.useLibrary = false
    else sidebar.folder.useLibrary = false
    if (mode === 'legacy-folder') delete sidebar.effective
    const ctx = fakeCtx({ rpcCalls, answers: { getSidebarState: sidebar } })
    globalThis.__dshMemuExports.apply(ctx)
    const tab = registrations.filter(row => row.slot === 'sidebar.right.pane.tab').at(-1)
    const element = tab.component({ ctx, t: key => key, sessionId: 'probe-session' })
    const first = await renderPage(element.type, element.props, undefined, { remount: true })
    for (const effect of first.effects) effect.fn()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.ok(rpcCalls.some(row => row.endpoint === 'getSidebarState'), mode)
    assert.equal(rpcCalls.some(row => row.endpoint === 'listEntityMergeReviews'), false, mode)
    const tree = (await renderPage(element.type, element.props)).tree
    assert.ok(!treeText(tree).includes('entityReviewSidebarTitle'), mode)
  }
})

test('the memory UI renders the read-only arousal/dominance/emotionSource line', () => {
  const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  for (const key of ['arousalLabel', 'dominanceLabel', 'emotionSourceLabel', 'emotionSourceModel', 'emotionSourceSession', 'emotionSourceContent', 'emotionSourceUnknown']) {
    assert.ok(src.includes(key), `missing ${key}`)
  }
  assert.match(src, /emotionMetaText\(f, t\)/, 'the card tag must expose affect metadata in its title')
  assert.match(src, /emotionMetaText\(shown, t\)/, 'the drawer must render the read-only affect line')
})

test('the sidebar run log keeps five rows and links its header to the WebUI logs page', () => {
  const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  // 侧栏只显示正常流水（失败由「整理提醒」负责），列表仍是最近 5 条。
  assert.match(src, /runLog\.filter\(\(row\) => logRowState\(row\) !== 'failed'\)/, 'the sidebar run log must drop failed rows')
  assert.match(src, /sidebarRuns\.slice\(0, 5\)/, 'the sidebar shows the five newest runs, not an unbounded list')
  assert.match(src, /openWebUiPage\('logs'\)/, 'the run-log header must open the WebUI logs page')
  assert.match(src, /runLogOpen/, 'the jump needs a visible label')
  // 红色只属于 WebUI 的总日志页：侧栏整段不过 logRowClass（失败行已被过滤），
  // 判据仍集中在 logRowState 一处，改口径只改那一处。
  assert.equal((src.match(/className: logRowClass\(row\)/g) || []).length, 1, 'only the WebUI logs page marks row state')
  assert.ok(src.includes('const sidebarRuns = runLog.filter('), 'the sidebar must filter failed rows before rendering')
  assert.ok(!/tone: row\.level === 'error' \? 'warn'/.test(src), 'the old level-only predicate must not come back')
})

// The browser row is the only place a human can see that a memory is marked
// "never say this out loud" or "secret" without opening the JSON. The badges are
// driven by fields that used to be stored and ignored, so a regression here is
// silent: the data stays correct and the warning disappears.
function walkNodes(node, visit, depth = 0) {
  if (node === null || node === undefined || depth > 400) return
  if (Array.isArray(node)) {
    for (const child of node) walkNodes(child, visit, depth + 1)
    return
  }
  if (typeof node !== 'object') return
  if (visit(node, depth) === false) return
  if (typeof node.type === 'function') {
    walkNodes(node.type(node.props), visit, depth + 1)
    return
  }
  walkNodes(node.props?.children, visit, depth + 1)
}

test('the memory browser badges what a memory is allowed to say', async () => {
  const ctx = fakeCtx()
  const originalGetState = RPC_ANSWERS.getState
  const originalSettingsState = RPC_ANSWERS.getSettingsState
  const originalLibraries = RPC_ANSWERS.listLibraries
  const loaded = {
    ...EMPTY_STATE,
    libraries: [{ id: 'lib-1', name: 'demo', scopeKey: '/proj/demo', privateCount: 2 }],
  }
  // The pane reads the library list through both endpoints depending on the page.
  RPC_ANSWERS.getState = loaded
  RPC_ANSWERS.getSettingsState = loaded
  RPC_ANSWERS.browseLibrary = {
    source: 'engine',
    files: [
      {
        id: 'mem-quiet',
        title: 'the attic',
        content: 'he never told his brother',
        layer: 'short_term',
        status: 'active',
        decay: 0.5,
        disclosure: 'never_say',
        visibility: 'secret',
        owner: 'about_user',
        // 相对时间，不写死当天某一刻：短条目一旦过期就变成 inactive，行内编辑器不再渲染，
        // 测试断言草稿能看到自己的过期状态，因此留出 6 小时余量。
        expiresAt: new Date(Date.now() + 6 * 3600 * 1000).toISOString(),
      },
      { id: 'mem-loud', title: 'shared fact', content: 'anything', layer: 'long_term', status: 'active', decay: 0.9, disclosure: 'can_tell', visibility: 'shared', owner: 'me' },
    ],
  }
  try {
    globalThis.__dshMemuExports.apply(ctx)
    const settings = registrations.filter((r) => r.slot === 'settings.section').pop()
    assert.ok(settings?.component, 'settings.section was not registered')

    const first = await renderPage(settings.component, { ctx, t: (key) => key }, undefined, { remount: true })
    collectPageHook()
    for (const effect of first.effects) effect.fn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    // Open the library the way a click would: pick it, then press reload.
    let tree = (await renderPage(settings.component, { ctx, t: (key) => key }, 5)).tree
    const picker = []
    walkNodes(tree, (node) => {
      // The layer picker of the new-memory form is also a <select>; only this one
      // lists libraries.
      const options = Array.isArray(node.props?.children) ? node.props.children : []
      if (node.type === 'select' && options.some((option) => option?.props?.value === 'lib-1')) picker.push(node)
    })
    assert.equal(picker.length, 1, 'the library picker did not render')
    picker[0].props.onChange({ target: { value: 'lib-1' } })

    tree = (await renderPage(settings.component, { ctx, t: (key) => key }, 5)).tree
    const reload = []
    walkNodes(tree, (node) => {
      if (typeof node.type === 'function' && node.props?.children === 'reload') reload.push(node)
    })
    assert.equal(reload.length, 1, 'the reload button did not render')
    reload[0].props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    tree = (await renderPage(settings.component, { ctx, t: (key) => key }, 5)).tree
    const text = treeText(tree)
    // Every row carries three editor selects, so each enum label also appears in the
    // option lists: two rows = 2 occurrences. A badge is the third.
    const count = (needle) => text.split(needle).length - 1
    assert.match(text, /layerShortTerm/, 'a short-term entry renders its layer instead of an empty tag')
    assert.equal(count('discNeverSay'), 3, 'never_say is visible without opening the entry')
    assert.equal(count('discCanTell'), 2, 'the default say-ability stays quiet — options only')
    assert.equal(count('visSecret'), 3, 'a secret is flagged while scanning')
    assert.equal(count('visShared'), 2, 'and so does the default visibility')
    assert.equal(count('ownerAboutUser'), 3, 'whose fact it is shows up too')
    assert.equal(count('shortTermExpires'), 1, 'and a draft shows when it dies')
    assert.ok(!text.includes('[object Object]'), 'a badge rendered an object as text')
  } finally {
    RPC_ANSWERS.getState = originalGetState
    RPC_ANSWERS.getSettingsState = originalSettingsState
    RPC_ANSWERS.listLibraries = originalLibraries
    delete RPC_ANSWERS.browseLibrary
  }
})

test('the memory browser decides pending reviews in place', async () => {
  // 待复核条目在浏览页的复核池里就有接受/丢弃按钮，不必绕去全局页队列；
  // 点击走的是同一个 resolveReview RPC，带本库 libraryId。
  const rpcCalls = []
  const ctx = fakeCtx({ rpcCalls })
  const originalGetState = RPC_ANSWERS.getState
  const originalSettingsState = RPC_ANSWERS.getSettingsState
  const loaded = {
    ...EMPTY_STATE,
    libraries: [{ id: 'lib-1', name: 'demo', scopeKey: '/proj/demo', privateCount: 1 }],
  }
  RPC_ANSWERS.getState = loaded
  RPC_ANSWERS.getSettingsState = loaded
  RPC_ANSWERS.browseLibrary = {
    source: 'engine',
    files: [
      { id: 'mem-pending', title: 'pending fact', content: 'awaiting a human', layer: 'long_term', status: 'pending_review', decay: 0.5, disclosure: 'can_tell', visibility: 'shared' },
      { id: 'mem-active', title: 'settled fact', content: 'already true', layer: 'long_term', status: 'active', decay: 0.9, disclosure: 'can_tell', visibility: 'shared' },
    ],
  }
  RPC_ANSWERS.resolveReview = { id: 'mem-pending', status: 'active', resolution: 'replace' }
  RPC_ANSWERS.listReviews = { items: [] }
  try {
    globalThis.__dshMemuExports.apply(ctx)
    const settings = registrations.filter((r) => r.slot === 'settings.section').pop()
    const first = await renderPage(settings.component, { ctx, t: (key) => key }, undefined, { remount: true })
    collectPageHook()
    for (const effect of first.effects) effect.fn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    let tree = (await renderPage(settings.component, { ctx, t: (key) => key }, 5)).tree
    const picker = []
    walkNodes(tree, (node) => {
      const options = Array.isArray(node.props?.children) ? node.props.children : []
      if (node.type === 'select' && options.some((option) => option?.props?.value === 'lib-1')) picker.push(node)
    })
    picker[0].props.onChange({ target: { value: 'lib-1' } })
    tree = (await renderPage(settings.component, { ctx, t: (key) => key }, 5)).tree
    const reload = []
    walkNodes(tree, (node) => {
      if (typeof node.type === 'function' && node.props?.children === 'reload') reload.push(node)
    })
    reload[0].props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    // 切到复核池：页签文案是 poolReview + 计数。
    tree = (await renderPage(settings.component, { ctx, t: (key) => key }, 5)).tree
    const reviewTab = []
    walkNodes(tree, (node) => {
      if (node.type === 'button' && String(node.props?.children || '').startsWith('poolReview')) reviewTab.push(node)
    })
    assert.equal(reviewTab.length, 1, 'the review pool tab did not render')
    reviewTab[0].props.onClick()
    tree = (await renderPage(settings.component, { ctx, t: (key) => key }, 5)).tree
    for (const effect of effects) effect.fn()
    await new Promise(resolve => setTimeout(resolve, 0))
    tree = (await renderPage(settings.component, { ctx, t: (key) => key }, 5)).tree
    const buttons = []
    walkNodes(tree, (node) => {
      if (typeof node.type === 'function' && (node.props?.children === 'accept' || node.props?.children === 'reject')) buttons.push(node)
    })
    assert.equal(buttons.length, 2, 'the pending row offers exactly accept and reject')
    const accept = buttons.find((node) => node.props.children === 'accept')
    accept.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const resolved = rpcCalls.filter((call) => call.endpoint === 'resolveReview')
    assert.equal(resolved.length, 1, 'accept fires exactly one resolveReview')
    assert.equal(resolved[0].payload.id, 'mem-pending')
    assert.equal(resolved[0].payload.libraryId, 'lib-1')
    assert.equal(resolved[0].payload.action, 'accept')
  } finally {
    RPC_ANSWERS.getState = originalGetState
    RPC_ANSWERS.getSettingsState = originalSettingsState
    delete RPC_ANSWERS.browseLibrary
    delete RPC_ANSWERS.resolveReview
    delete RPC_ANSWERS.listReviews
  }
})

test('the memory wall drawer decides pending reviews without leaving the wall', async () => {
  const rpcCalls = []
  const ctx = fakeCtx({ rpcCalls })
  const originalGetState = RPC_ANSWERS.getState
  const originalSettingsState = RPC_ANSWERS.getSettingsState
  const loaded = {
    ...EMPTY_STATE,
    libraries: [{ id: 'lib-1', name: 'demo', scopeKey: '/proj/demo', privateCount: 1 }],
  }
  RPC_ANSWERS.getState = loaded
  RPC_ANSWERS.getSettingsState = loaded
  RPC_ANSWERS.browseWall = {
    total: 1,
    items: [{ id: 'mem-pending', libraryId: 'lib-1', libraryName: 'demo', title: 'pending fact', preview: 'awaiting a human', layer: 'long_term', status: 'pending_review', source: 'inferred', decay: 0.5, tags: [] }],
  }
  RPC_ANSWERS.getMemory = { id: 'mem-pending', libraryId: 'lib-1', entry: { title: 'pending fact', content: 'awaiting a human', status: 'pending_review', layer: 'long_term', disclosure: 'can_tell' }, attachments: [] }
  RPC_ANSWERS.resolveReview = { id: 'mem-pending', status: 'active', resolution: 'replace' }
  try {
    globalThis.__dshMemuExports.apply(ctx)
    const settings = registrations.filter((r) => r.slot === 'settings.section').pop()
    const first = await renderPage(settings.component, { ctx, t: (key) => key }, undefined, { remount: true })
    collectPageHook()
    for (const effect of first.effects) effect.fn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    let tree = (await renderPage(settings.component, { ctx, t: (key) => key }, 9)).tree
    // 墙的数据加载在 MemoryWallPanel 自己的 effect 里：展开子组件登记 effect 再执行。
    treeText(tree)
    for (const effect of effects) effect.fn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = (await renderPage(settings.component, { ctx, t: (key) => key }, 9)).tree
    // 墙默认看活跃池；待复核条目在复核池，先切池再找卡片。
    const poolTab = []
    walkNodes(tree, (node) => {
      if (node.type === 'button' && String(node.props?.children || '').startsWith('poolReview')) poolTab.push(node)
    })
    assert.equal(poolTab.length, 1, 'the wall review pool tab did not render')
    poolTab[0].props.onClick()
    tree = (await renderPage(settings.component, { ctx, t: (key) => key }, 9)).tree
    treeText(tree)
    for (const effect of effects) effect.fn()
    await new Promise(resolve => setTimeout(resolve, 0))
    tree = (await renderPage(settings.component, { ctx, t: (key) => key }, 9)).tree
    const cards = []
    walkNodes(tree, (node) => {
      if (node.type === 'button' && String(node.props?.className || '').includes('dshm-wall-item')) cards.push(node)
    })
    assert.equal(cards.length, 1, 'the pending card did not render on the wall')
    cards[0].props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    tree = (await renderPage(settings.component, { ctx, t: (key) => key }, 9)).tree
    const buttons = []
    walkNodes(tree, (node) => {
      if (typeof node.type === 'function' && (node.props?.children === 'accept' || node.props?.children === 'reject')) buttons.push(node)
    })
    assert.equal(buttons.length, 2, 'the drawer offers accept and reject for a pending review')
    buttons.find((node) => node.props.children === 'reject').props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const resolved = rpcCalls.filter((call) => call.endpoint === 'resolveReview')
    assert.equal(resolved.length, 1, 'reject fires exactly one resolveReview')
    assert.equal(resolved[0].payload.id, 'mem-pending')
    assert.equal(resolved[0].payload.libraryId, 'lib-1')
    assert.equal(resolved[0].payload.action, 'reject')
  } finally {
    RPC_ANSWERS.getState = originalGetState
    RPC_ANSWERS.getSettingsState = originalSettingsState
    delete RPC_ANSWERS.browseWall
    delete RPC_ANSWERS.getMemory
    delete RPC_ANSWERS.resolveReview
  }
})

test('the browse search box asks the server after debounce and labels loaded counts', async () => {
  // 搜索必须覆盖未加载的正文；服务端负责筛选，清空查询也要开启新的快照。
  const originalGetState = RPC_ANSWERS.getState
  const originalSettingsState = RPC_ANSWERS.getSettingsState
  const loaded = { ...EMPTY_STATE, libraries: [{ id: 'lib-1', name: 'demo', scopeKey: '/proj/demo', privateCount: 2 }] }
  RPC_ANSWERS.getState = loaded
  RPC_ANSWERS.getSettingsState = loaded
  RPC_ANSWERS.browseLibrary = {
    source: 'engine',
    files: [
      { id: 'mem-attic', title: 'the attic', content: 'he never told his brother', layer: 'long_term', status: 'active', decay: .5 },
      { id: 'mem-loud', title: 'shared fact', content: 'anything', layer: 'long_term', status: 'active', decay: .9 },
    ],
  }
  try {
    const rpcCalls = []
    const ctx = fakeCtx({ rpcCalls, answers: { browseLibrary: payload => {
      const files = RPC_ANSWERS.browseLibrary.files.filter(file => !payload.query || file.title.includes(payload.query))
      return { ok: true, value: { source: 'index', files, total: files.length, snapshotRevision: payload.query || 'all' } }
    } } })
    globalThis.__dshMemuExports.apply(ctx)
    const settings = registrations.filter((r) => r.slot === 'settings.section').pop()
    const props = { ctx, t: (key) => key }
    const render = (page, remount = false) => renderPage(settings.component, props, page, { remount })
    const first = await render(undefined, true)
    collectPageHook()
    for (const effect of first.effects) effect.fn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    let tree = (await render(5)).tree
    const picker = []
    walkNodes(tree, (node) => {
      const options = Array.isArray(node.props?.children) ? node.props.children : []
      if (node.type === 'select' && options.some((option) => option?.props?.value === 'lib-1')) picker.push(node)
    })
    picker[0].props.onChange({ target: { value: 'lib-1' } })
    tree = (await render(5)).tree
    const reload = []
    walkNodes(tree, (node) => { if (node.type === 'button' && node.props?.children === 'reload') reload.push(node) })
    reload[0].props.onClick()
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0))
    tree = (await render(5)).tree

    // Rows carry their title in an editor input, so counting rendered values beats
    // grepping the flattened tree.
    const snapshot = (node) => {
  const titles = []
      let rows = 0
      walkNodes(node, (n) => {
        if (n.type === 'button' && n.props?.children === 'archive') rows++
        if (n.type === 'input' && (n.props?.value === 'the attic' || n.props?.value === 'shared fact')) titles.push(n.props.value)
      })
      return { rows, titles }
    }

    const before = snapshot(tree)
    assert.deepEqual(before, { rows: 2, titles: ['the attic', 'shared fact'] }, 'both rows render before filtering')
    rpcCalls.length = 0
    const box = []
    walkNodes(tree, (node) => { if (node.type === 'input' && node.props?.placeholder === 'browseSearchPlaceholder') box.push(node) })
    assert.equal(box.length, 1, 'no search box under 当前记忆库')
    box[0].props.onChange({ target: { value: 'attic' } })
    await render(5)
    for (const effect of effects) effect.fn()
    assert.equal(rpcCalls.filter(call => call.endpoint === 'browseLibrary').length, 0, 'typing waits for trailing debounce')
    await new Promise(resolve => setTimeout(resolve, 280))
    await render(5)
    for (const effect of effects) effect.fn()
    await new Promise(resolve => setTimeout(resolve, 0))
    const filteredTree = (await render(5)).tree
    assert.deepEqual(snapshot(filteredTree), { rows: 1, titles: ['the attic'] }, 'the filter keeps only the matching row')
    assert.match(treeText((await render(5)).tree), /memoryLoaded 1 \/ 1/, 'the counter names loaded rows and server query total')
    assert.match(treeText((await render(5)).tree), /browseActiveTab \(memoryLoaded 1\)/, 'tab counts explicitly describe the loaded subset')
    assert.equal(rpcCalls.filter(call => call.endpoint === 'browseLibrary').at(-1).payload.query, 'attic')
    box[0].props.onChange({ target: { value: 'no-such-memory' } })
    assert.match(treeText((await render(5)).tree), /browseActiveTab \(memoryLoaded 0\)/, 'an unsettled query cannot display an old query count')
    const clear = []
    walkNodes((await render(5)).tree, (node) => { if (node.type === 'button' && node.props?.children === 'browseSearchClear') clear.push(node) })
    assert.equal(clear.length, 1, 'no way to clear the query')
    clear[0].props.onClick()
    await render(5)
    for (const effect of effects) effect.fn()
    await new Promise(resolve => setTimeout(resolve, 280))
    await render(5)
    for (const effect of effects) effect.fn()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(snapshot((await render(5)).tree), before, 'clearing the query brings the library back')
  } finally {
    RPC_ANSWERS.getState = originalGetState
    RPC_ANSWERS.getSettingsState = originalSettingsState
    delete RPC_ANSWERS.browseLibrary
  }
})

test('the WebUI buttons open a new tab and never navigate this one', async () => {
  const opened = []
  const navigated = []
  const originalWindow = { open: globalThis.window.open, location: globalThis.window.location }
  globalThis.window.location = { href: 'http://host/app', assign: (url) => navigated.push(url) }
  try {
    const ctx = fakeCtx()
    globalThis.__dshMemuExports.apply(ctx)
    const settings = registrations.filter((r) => r.slot === 'settings.section').pop()
    assert.ok(settings?.component, 'settings.section was not registered')

    const first = await renderPage(settings.component, { ctx, t: (key) => key }, undefined, { remount: true })
    collectPageHook()
    for (const effect of first.effects) effect.fn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    const buttons = []
    walkNodes((await renderPage(settings.component, { ctx, t: (key) => key }, 0)).tree, (node) => {
      if (node.type === 'button' && node.props?.children === 'openMemu') buttons.push(node)
    })
    assert.equal(buttons.length, 1, 'the WebUI button did not render')

    globalThis.window.open = (url) => { opened.push(url); return { focus() {}, opener: null } }
    buttons[0].props.onClick()
    assert.equal(opened.length, 1, 'a popup was requested')
    assert.ok(opened[0].includes('/dsh-memu-memory/ui') && /[?&]theme=(light|dark)/.test(opened[0]) && opened[0].endsWith('#/settings/engine'), `unexpected url: ${opened[0]}`)
    assert.deepEqual(navigated, [], 'no fallback navigation while the popup works')

    // Blocked popups return null: fall back to an in-app overlay. Navigating this
    // tab would unload the app and look like a forced refresh on the way back.
    appendedNodes.length = 0
    globalThis.window.open = () => null
    buttons[0].props.onClick()
    assert.equal(appendedNodes.length, 1, 'blocked popups open an in-app overlay')
    const overlay = appendedNodes[0]
    assert.equal(overlay.attrs['data-dsh-memu-memory-webui'], '', 'the overlay is marked')
    const frame = overlay.children.find((child) => child.tag === 'iframe')
    assert.ok(frame, 'the overlay hosts an iframe')
    assert.ok(String(frame.src).includes('/dsh-memu-memory/ui') && /[?&]theme=(light|dark)/.test(String(frame.src)) && String(frame.src).endsWith('#/settings/engine'), `unexpected url: ${frame.src}`)
    assert.deepEqual(navigated, [], 'the current tab is never navigated')
    // The close control lives inside the page; the overlay only waits for its message.
    assert.equal(overlay.children.length, 1, 'no floating chrome outside the panel')
  } finally {
    globalThis.window.open = originalWindow.open
    globalThis.window.location = originalWindow.location
  }
})

test('the browser relations entry routes the chosen library without mounting legacy graph management', async () => {
  const rpcCalls = [], opened = [], savedOpen = globalThis.window.open
  const ctx = fakeCtx({ rpcCalls, answers: { getSettingsState: { ...EMPTY_STATE, libraries: [{ id: 'lib-a', name: 'A' }, { id: 'lib-b', name: 'B' }] } } })
  try {
    globalThis.__dshMemuExports.apply(ctx)
    const settings = registrations.filter(row => row.slot === 'settings.section').pop()
    const props = { ctx, t: key => key }
    const first = await renderPage(settings.component, props, undefined, { remount: true })
    collectPageHook()
    for (const effect of first.effects) effect.fn()
    await new Promise(resolve => setTimeout(resolve, 0))
    const pickers = [], tabs = []
    walkNodes((await renderPage(settings.component, props, 5)).tree, node => {
      if (node.type === 'select' && node.props.value === 'lib-a') pickers.push(node)
      if (node.props?.role === 'tab' && node.props.children === 'relations') tabs.push(node)
    })
    pickers[0].props.onChange({ target: { value: 'lib-b' } })
    tabs[0].props.onClick()
    const legacy = [], buttons = []
    const pass = await renderPage(settings.component, props, 5)
    walkNodes(pass.tree, node => {
      if (node.type?.name === 'GraphPanel') { legacy.push(node); return false }
      if (node.type === 'button' && node.props.children === 'openGraphStudio') buttons.push(node)
    })
    for (const effect of pass.effects) effect.fn()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(legacy.length, 0)
    assert.equal(buttons.length, 1)
    assert.ok(!rpcCalls.some(row => ['listEntities', 'suggestEntityMerges', 'getAnchorCandidates', 'mergeEntities'].includes(row.endpoint)))
    globalThis.window.open = url => { opened.push(url); return { focus() {} } }
    buttons[0].props.onClick()
    assert.match(opened[0], /[?&]libraryId=lib-b(?:&|#)/)
    assert.ok(opened[0].endsWith('#/settings/graph'))
  } finally { globalThis.window.open = savedOpen }
})

test('the sidebar and the settings page hand out the same WebUI button', async () => {
  // Two spellings of one action is how the panes drift: the sidebar used to label
  // this button openSettingsShort while the settings page used openWebUi. Both
  // surfaces now render the same widget with the same label, hint and handler, and
  // the embedded settings page drops its own copy so the sidebar never shows two.
  async function renderSurface(component, props, page) {
    hooks = []
    pageHookIndex = -1
    const first = await renderPage(component, props, page, { remount: true })
    if (page !== undefined) collectPageHook()
    for (const effect of first.effects) effect.fn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const tree = (await renderPage(component, props, page)).tree
    const found = []
    walkNodes(tree, (node) => {
      if (node.type === 'button' && node.props?.children === 'openMemu') found.push(node)
    })
    return { tree, found }
  }

  const ctx = fakeCtx()
  globalThis.__dshMemuExports.apply(ctx)
  const settings = registrations.filter((r) => r.slot === 'settings.section').pop()
  const tab = registrations.filter((r) => r.slot === 'sidebar.right.pane.tab').pop()
  assert.ok(settings?.component && tab?.component, 'both surfaces are registered')

  const inSettings = await renderSurface(settings.component, { ctx, t: (key) => key }, 0)
  assert.equal(inSettings.found.length, 1, 'the settings page lost its WebUI button')

  const props = { ctx, t: (key) => key, sessionId: 'probe-session' }
  const wrapper = tab.component(props)
  const inner = typeof wrapper.type === 'function' ? wrapper.type : tab.component
  const innerProps = typeof wrapper.type === 'function' ? wrapper.props : props
  const inSidebar = await renderSurface(inner, innerProps, undefined)
  assert.equal(inSidebar.found.length, 1, 'the sidebar lost its WebUI button')
  assert.ok(!treeText(inSidebar.tree).includes('openSettings'), 'a second settings entry must not return')

  // The panel returns early while the conversation is still unknown, before its
  // `pages` array is built. Effects scheduled by that render still run, and one of
  // them reads `pages` — touching it then is a temporal-dead-zone error that the
  // sidebar surfaces as "dsh-better-sidebar: Cannot access 'pages' before
  // initialization". Rendering without a session must stay quiet.
  // 未选择对话时不再伪装成加载中：明确说"记忆默认关闭"，也不去铺开全部记忆。
  for (const empty of [null, undefined]) {
    const quiet = await renderSurface(inner, { ...innerProps, sessionId: empty }, undefined)
    const text = treeText(quiet.tree)
    assert.ok(text.includes('noConversation'), 'the unbound panel does not say no conversation is selected')
    assert.ok(text.includes('noConversationHint'), 'the unbound panel does not say memory is off by default')
    assert.ok(!text.includes('memoryPromptTitle'), 'the unbound panel opened the new-session prompt')
  }

  for (const node of [...inSettings.found, ...inSidebar.found]) {
    assert.equal(node.props.className, 'dshm-btn', 'the button bypasses the shared widget')
    assert.equal(node.props.title, 'openWebUiHint', 'the button carries a different hint')
    assert.equal(typeof node.props.onClick, 'function', 'the button has no handler')
  }
  // The old keys are gone rather than kept around as a second spelling.
  const text = `${treeText(inSettings.tree)} ${treeText(inSidebar.tree)}`
  assert.ok(!text.includes('openSettingsShort'), 'the second WebUI label came back')
})

test('sidebar distinguishes folder ceilings from a conversation opt-out', async () => {
  const original = RPC_ANSWERS.getSidebarState
  try {
    for (const blocked of [false, true]) {
      const folder = { scopeKey: '/proj/demo', useLibrary: !blocked, useGlobal: !blocked }
      RPC_ANSWERS.getSidebarState = { ...original,
        binding: { ...original.binding, useLibrary: false, useGlobal: false },
        folder, effective: { folder, useLibrary: false, useGlobal: false, enabled: false },
      }
      const ctx = fakeCtx()
      globalThis.__dshMemuExports.apply(ctx)
      const tab = registrations.filter(r => r.slot === 'sidebar.right.pane.tab').pop()
      const props = { ctx, t: key => key, sessionId: 'probe-session' }
      const wrapper = tab.component(props)
      const component = typeof wrapper.type === 'function' ? wrapper.type : tab.component
      const innerProps = typeof wrapper.type === 'function' ? wrapper.props : props
      const first = await renderPage(component, innerProps, undefined, { remount: true })
      for (const effect of first.effects) effect.fn()
      await new Promise(resolve => setTimeout(resolve, 0))
      await new Promise(resolve => setTimeout(resolve, 0))
      const text = treeText((await renderPage(component, innerProps)).tree)
      assert.ok(text.includes(blocked ? 'folderNoMemory' : 'conversationNoMemory'))
      assert.ok(!text.includes(blocked ? 'conversationNoMemory' : 'folderNoMemory'))
    }
  } finally { RPC_ANSWERS.getSidebarState = original }
})

test('every pick-one-of-these control uses the same tab strip', async () => {
  // The settings rail, the prompt scope, the browser's active/archived split and
  // the memory backend are one widget (dshm-nav-item). They used to be three
  // widgets with three different hover and focus states, which is what read as
  // "the sidebar and the settings page do not match".
  const ctx = fakeCtx()
  globalThis.__dshMemuExports.apply(ctx)
  const settings = registrations.filter((r) => r.slot === 'settings.section').pop()

  const first = await renderPage(settings.component, { ctx, t: (key) => key }, undefined, { remount: true })
  collectPageHook()
  for (const effect of first.effects) effect.fn()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))

  const orphans = []
  for (let page = 0; page < 12; page++) {
    const { tree } = await renderPage(settings.component, { ctx, t: (key) => key }, page)
    walkNodes(tree, (node) => {
      if (node.type !== 'button') return
      const className = String(node.props?.className || '')
      if (node.props?.role === 'tab' && !className.includes('dshm-nav-item')) {
        orphans.push(`page ${page}: ${JSON.stringify(node.props?.children)}`)
      }
      if (className.includes('dshm-nav-item')) {
        assert.equal(typeof node.props.onClick, 'function', `page ${page} lost a tab handler`)
      }
    })
  }
  assert.deepEqual(orphans, [], 'a tab strip sits outside the shared widget')
})

// Task C: the statistics page is data-driven, so it only paints after two lazy
// loads (pick the first library, then read its stats). The charts are hand-written
// SVG — counting nodes is the honest check that thirty bars and one dot per memory
// actually reached the DOM, and that an empty day did not become NaN.
test('the statistics page draws the daily bars, the scatter and the shortlist', async () => {
  const ctx = fakeCtx()
  const originalState = RPC_ANSWERS.getSettingsState
  RPC_ANSWERS.getSettingsState = {
    ...EMPTY_STATE,
    libraries: [{ id: 'lib-1', name: 'demo', scopeKey: '/proj/demo' }],
  }
  RPC_ANSWERS.getStats = {
    libraryId: 'lib-1',
    available: true,
    keptDays: 90,
    windowDays: 30,
    days: Array.from({ length: 30 }, (_, i) => ({
      date: `2026-09-${String(i + 1).padStart(2, '0')}`,
      written: i === 29 ? 2 : 0,
      injected: i % 3,
      recalled: 0,
      archived: 0,
    })),
    totals: { written: 2, injected: 30, recalled: 4, archived: 1 },
    ratio: { windowDays: 7, written: 2, injected: 9 },
    health: { total: 2, active: 2, marginalized: 0, archived: 0, pendingReview: 0, avgStrength: 0.71 },
    distribution: [
      { id: 'mem-a', title: 'often recalled', layer: 'long_term', ageDays: 3, injectCount: 4, accessCount: 2 },
      { id: 'mem-b', title: 'never recalled', layer: 'long_term', ageDays: 9, injectCount: 0, accessCount: 0 },
    ],
    distributionTotal: 2,
    stale: [{ id: 'mem-b', title: 'never recalled', daysSinceTouch: 9 }],
  }
  const run = async (effectsToRun) => {
    for (const effect of effectsToRun) effect.fn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  try {
    globalThis.__dshMemuExports.apply(ctx)
    const settings = registrations.filter((r) => r.slot === 'settings.section').pop()
    const first = await renderPage(settings.component, { ctx, t: (key) => key }, undefined, { remount: true })
    collectPageHook()
    await run(first.effects)

    let pass = await renderPage(settings.component, { ctx, t: (key) => key }, 8)
    await run(pass.effects)
    pass = await renderPage(settings.component, { ctx, t: (key) => key }, 8)
    await run(pass.effects)
    const { tree } = await renderPage(settings.component, { ctx, t: (key) => key }, 8)

    const counts = { rects: 0, circles: 0 }
    walkNodes(tree, (node) => {
      if (node.type === 'rect') counts.rects += 1
      if (node.type === 'circle') counts.circles += 1
    })
    assert.equal(counts.rects, 30, 'thirty daily bars, including the quiet days')
    assert.equal(counts.circles, 2, 'one scatter dot per memory')
    const text = treeText(tree)
    assert.match(text, /statsWritten/, 'the window totals render')
    assert.match(text, /statsStaleDays/, 'the archive shortlist renders')
    assert.ok(!text.includes('NaN'), 'an empty day must not paint NaN')
    assert.ok(!text.includes('[object Object]'), 'the page rendered an object as text')
  } finally {
    RPC_ANSWERS.getSettingsState = originalState
    delete RPC_ANSWERS.getStats
  }
})

test('the memory tab is registered exactly once, with or without better-sidebar', () => {
  function appCtx(initialBetter) {
    const seen = { native: [], better: [], pending: {} }
    let better = initialBetter
    const slotsScope = { effect: (fn) => { try { fn() } catch {} }, register: () => () => {}, inject: (_n, cb) => cb(slotsScope) }
    const scope = {
      effect: (fn) => { const dispose = fn(); return () => { try { dispose?.() } catch {} } },
      get: (name) => (name === 'betterSidebar' ? better : undefined),
      sidebarRightTabs: {
        register: (spec) => {
          seen.native.push(spec)
          return () => { const at = seen.native.indexOf(spec); if (at >= 0) seen.native.splice(at, 1) }
        },
      },
      slots: { inject: (_n, cb) => cb(slotsScope), register: () => () => {} },
    }
    const ctx = {
      effect: () => {},
      locale: { register: () => () => {}, bind: () => (key) => key, get: () => 'zh' },
      connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {}, ids: [] }) } },
      get: (name) => (name === 'betterSidebar' ? better : undefined),
      slots: { inject: (_n, cb) => cb(scope), register: () => () => {} },
      inject: (deps, callback) => {
        const key = deps[0]
        seen.pending[key] = callback
        if (key === 'betterSidebar' && !better) return
        callback(scope)
      },
    }
    return {
      ctx,
      seen,
      later(service) { better = service; seen.pending.betterSidebar(scope) },
    }
  }

  let betterCalls = 0
  const betterService = () => ({ registerTab: () => { betterCalls += 1; return () => {} } })

  // No better-sidebar: the native tab is the only entry.
  const a = appCtx(null)
  globalThis.__dshMemuExports.apply(a.ctx)
  assert.equal(a.seen.native.length, 1, 'native tab registered when better-sidebar is absent')
  assert.equal(a.seen.better.length, 0)
  const nativeGuide = a.seen.native[0].guide?.[0]
  assert.equal(typeof nativeGuide?.icon, 'function', 'sidebar guide entry must provide its own glyph')
  const iconTree = nativeGuide.icon({ size: 26 })
  assert.equal(iconTree.type, 'svg', 'guide icon renders as inline SVG')
  assert.equal(iconTree.props.width, 26, 'guide icon honors the host size')
  assert.ok(iconTree.props.children?.length > 0, 'guide icon carries visible paths')

  // Installed up front: only its tab, otherwise the start list shows two.
  const b = appCtx(betterService())
  globalThis.__dshMemuExports.apply(b.ctx)
  assert.equal(b.seen.native.length, 0, 'native tab must not register when better-sidebar exists')
  assert.equal(betterCalls, 1, 'its own tab is registered instead')

  // Installed after us: the native tab we already registered has to go.
  const c = appCtx(null)
  globalThis.__dshMemuExports.apply(c.ctx)
  assert.equal(c.seen.native.length, 1)
  let betterRegistrations = 0
  c.later({ registerTab: () => { betterRegistrations += 1; return () => {} } })
  assert.equal(c.seen.native.length, 0, 'late better-sidebar removes the native tab')
  assert.equal(betterRegistrations, 1, 'and registers its own')
})

// Exercise the actual settings component, not source-text matches: stale vector
// configuration must not escape the Agent gate, and rendering must never install.
async function renderVectorSettings(t, overrides = {}, answers = {}, pageValue = 1) {
  const loaded = {
    ...EMPTY_STATE,
    ...overrides,
    settings: { ...EMPTY_STATE.settings, ...overrides.settings },
    memuConfig: { ...EMPTY_STATE.memuConfig, ...overrides.memuConfig },
  }
  const rpcCalls = []
  const ctx = fakeCtx({ answers: { getSettingsState: loaded, ...answers }, rpcCalls })
  globalThis.__dshMemuExports.apply(ctx)
  const settings = registrations.filter((r) => r.slot === 'settings.section').pop()
  assert.ok(settings?.component, 'settings.section was not registered')
  const props = { ctx, t: (key) => key }
  const first = await renderPage(settings.component, props, undefined, { remount: true })
  collectPageHook()
  const cleanups = []
  t.after(() => { for (const cleanup of cleanups.reverse()) cleanup() })
  for (const effect of first.effects) {
    const cleanup = effect.fn()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  }
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
  const tree = (await renderPage(settings.component, props, pageValue)).tree
  const nodes = []
  walkNodes(tree, (node) => { nodes.push(node) })
  const rerender = async () => {
    const { tree, effects } = await renderPage(settings.component, props, pageValue)
    const nodes = []
    walkNodes(tree, node => { nodes.push(node) })
    return { tree, nodes, effects }
  }
  return { tree, nodes, rpcCalls, rerender }
}

const VECTOR_CATALOG_FIXTURE = {
  catalog: [
    { id: 'fixture-download', displayName: 'Fixture Download Model', availability: 'available', dimension: 384, totalBytes: 100, providers: [{ id: 'modelscope', label: 'ModelScope' }] },
    { id: 'fixture-pending', displayName: 'Fixture Pending Model', availability: 'pending', pendingReasons: ['SHA-256 pending'], dimension: 384 },
    { id: 'fixture-installed', displayName: 'Fixture Installed Model', availability: 'available', dimension: 384, providers: [{ id: 'modelscope', label: 'ModelScope' }] },
  ],
  installations: { 'fixture-installed': { installed: true, fingerprintMatches: true, status: 'installed' } },
  vector: {},
}

test('the default Agent backend hides vector source, catalog and API configuration', async (t) => {
  const { tree, nodes, rpcCalls } = await renderVectorSettings(t, {
    memuConfig: { source: 'api', model: 'stale-api-model' },
    localVector: VECTOR_CATALOG_FIXTURE,
  })
  const text = treeText(tree)
  assert.match(text, /backendAgent/)
  assert.ok(nodes.some((node) => node.type === 'button' && node.props.children === 'backendAgent' && node.props['aria-selected'] === true))
  for (const hidden of ['vectorSource', 'managedVector', 'Fixture Download Model', 'summaryModel']) {
    assert.ok(!text.includes(hidden), hidden + ' escaped the default Agent gate')
  }
  assert.ok(!nodes.some((node) => node.type === 'input' && node.props.value === 'stale-api-model'))
  assert.ok(!rpcCalls.some((call) => /downloadLocalVector|setEmbeddingSource|switchLocalVector/.test(call.endpoint)))
})

test('local vector settings render catalog controls and native download and migration progress', async (t) => {
  const { tree, nodes, rpcCalls } = await renderVectorSettings(t, {
    settings: { memoryBackend: 'api', vectorSource: 'local' },
    localVector: {
      ...VECTOR_CATALOG_FIXTURE,
      installations: {
        ...VECTOR_CATALOG_FIXTURE.installations,
        'fixture-download': { status: 'downloading', progress: { files: 2, done: 1, bytes: 25, totalBytes: 100, current: 'model.onnx' } },
      },
      vector: {
        active: { catalogId: 'previous-model' },
        requested: { catalogId: 'fixture-installed' },
        pending: { report: { progress: { completed: 2, total: 8, generation: 3, stage: 'embedding', current: { itemId: 'memory-2' } } } },
      },
    },
  })
  const text = treeText(tree)
  for (const visible of ['vectorSourceLocal', 'Fixture Download Model', 'Fixture Pending Model', 'SHA-256 pending', 'managedVectorDownloading', 'managedVectorSelected', 'managedVectorSwitch', 'managedVectorRollback', 'model.onnx', 'memory-2']) {
    assert.ok(text.includes(visible), visible + ' did not render')
  }
  const download = nodes.filter((node) => node.type === 'button' && node.props.children === 'managedVectorDownloading')
  assert.equal(download.length, 1, 'a pending manifest must not get a download button')
  assert.equal(download[0].props.disabled, true, 'an observed download cannot be submitted again')
  const progress = nodes.filter((node) => node.type === 'progress')
  assert.equal(progress.length, 2)
  assert.ok(progress.some((node) => node.props['aria-label'] === 'managedVectorProgress' && node.props.value === 25 && node.props.max === 100))
  assert.ok(progress.some((node) => node.props['aria-label'] === 'managedVectorRebuilding' && node.props.value === 2 && node.props.max === 8))
  assert.equal(nodes.filter((node) => node.props?.role === 'status' && node.props['aria-live'] === 'polite').length, 2)
  assert.ok(!nodes.some((node) => node.type === 'input' && node.props.type === 'password'), 'API key fields leaked into local source')
  assert.ok(!rpcCalls.some((call) => /downloadLocalVector|selectLocalVector|switchLocalVector/.test(call.endpoint)), 'rendering performed a model operation')
})

test('model cards show fixed sources and localize installation states without repeat selection', async (t) => {
  const view = await renderVectorSettings(t, {
    settings: { memoryBackend: 'api', vectorSource: 'local' },
    localVector: { ...VECTOR_CATALOG_FIXTURE,
      installations: { ...VECTOR_CATALOG_FIXTURE.installations, 'fixture-download': { status: 'absent' } },
      vector: { requested: { catalogId: 'fixture-installed' } } },
  })
  const cards = view.nodes.filter(node => node.props.className === 'dshm-model')
  assert.match(treeText(cards[0]), /managedVectorSource\s+ModelScope/)
  assert.match(treeText(cards[0]), /managedVectorNotDownloaded/)
  assert.ok(!treeText(cards[0]).includes('absent'))
  assert.equal(view.nodes.some(node => node.props.role === 'tab' && node.props.children === 'ModelScope'), false,
    'a fixed source is visible text rather than a fake selector')
  const selected = view.nodes.find(node => node.type === 'button' && node.props.children === 'managedVectorSelected')
  assert.equal(selected.props.disabled, true)
  const download = view.nodes.find(node => node.type === 'button' && node.props.children === 'managedVectorDownload')
  assert.equal(download.props.disabled, false)
})

test('changing a model source cancels the armed download and sends only the final confirmed provider', async (t) => {
  const view = await renderVectorSettings(t, {
    settings: { memoryBackend: 'api', vectorSource: 'local' },
    localVector: { ...VECTOR_CATALOG_FIXTURE, catalog: [{ ...VECTOR_CATALOG_FIXTURE.catalog[0],
      providers: [{ id: 'hf-mirror', label: 'hf-mirror' }, { id: 'huggingface', label: 'Hugging Face' }] }] },
  })
  const download = current => current.nodes.find(node => node.type === 'button' && node.props.title === 'managedVectorDownload')
  await download(view).props.onClick()
  const armed = await view.rerender()
  assert.equal(download(armed).props.children, 'confirmAction')
  await armed.nodes.find(node => node.props.role === 'tab' && node.props.children === 'Hugging Face').props.onClick()
  const changed = await view.rerender()
  assert.equal(download(changed).props.children, 'managedVectorDownload')
  assert.equal(changed.nodes.find(node => node.props.role === 'tab' && node.props.children === 'Hugging Face').props['aria-selected'], true)
  await download(changed).props.onClick()
  assert.equal(view.rpcCalls.filter(call => call.endpoint === 'downloadLocalVectorModel').length, 0)
  await download(await view.rerender()).props.onClick()
  const calls = view.rpcCalls.filter(call => call.endpoint === 'downloadLocalVectorModel')
  assert.deepEqual(calls.map(call => call.payload), [{ id: 'fixture-download', provider: 'huggingface', confirmed: true }])
})

test('model verification locks operations across windows and failed downloads expose retry', async (t) => {
  const localVector = { ...VECTOR_CATALOG_FIXTURE,
    runtime: { status: 'installed', ready: true },
    installations: { ...VECTOR_CATALOG_FIXTURE.installations, 'fixture-download': { status: 'verifying' } },
    vector: { active: { catalogId: 'previous-model' }, requested: { catalogId: 'fixture-installed' } } }
  const view = await renderVectorSettings(t, { settings: { memoryBackend: 'api', vectorSource: 'local' }, localVector })
  for (const title of ['managedVectorVerifying', 'managedVectorSwitch', 'managedVectorRollback']) {
    assert.equal(view.nodes.find(node => node.type === 'button' && node.props.title === title).props.disabled, true, title)
  }
  assert.match(view.nodes.find(node => node.type === 'button' && node.props.title === 'managedVectorSwitch').props.className, /dshm-primary-lg/)
  const failed = await renderVectorSettings(t, { settings: { memoryBackend: 'api', vectorSource: 'local' },
    localVector: { ...localVector, installations: { 'fixture-download': { status: 'failed', error: { message: 'fixture download error' } } } } })
  assert.ok(treeText(failed.tree).includes('managedVectorDownloadFailed'))
  const retry = failed.nodes.find(node => node.type === 'button' && node.props.children === 'managedVectorDownloadRetry')
  assert.equal(retry.props.disabled, false)
  assert.ok(failed.nodes.some(node => node.props.className === 'dshm-model-error' && treeText(node).includes('fixture download error')))
})

test('runtime download shows MB/s, selectable sources and pause/stop controls', async (t) => {
  const { tree, nodes, rpcCalls } = await renderVectorSettings(t, {
    settings: { memoryBackend: 'api', vectorSource: 'local' },
    localVector: {
      ...VECTOR_CATALOG_FIXTURE,
      runtime: {
        status: 'downloading',
        ready: false,
        sources: [
          { id: 'npmjs', label: 'npmjs' },
          { id: 'npmmirror', label: 'npmmirror' },
        ],
        downloadSource: 'npmjs',
        progress: {
          bytes: 50 * 1048576,
          totalBytes: 100 * 1048576,
          speedBps: 2.5 * 1048576,
          current: 'onnxruntime-node',
        },
      },
      vector: {},
    },
  })
  const text = treeText(tree)
  for (const visible of ['managedVectorPause', 'managedVectorStop', 'managedVectorRuntimeSource', 'npmjs', 'npmmirror', '2.5 MB/s']) {
    assert.ok(text.includes(visible), visible + ' did not render')
  }
  const progress = nodes.find((node) => node.type === 'progress' && node.props['aria-label'] === 'managedVectorProgress')
  assert.ok(progress, 'runtime progress bar missing')
  assert.equal(progress.props.value, 50 * 1048576)
  assert.equal(progress.props.max, 100 * 1048576)
  const pause = nodes.find((node) => node.type === 'button' && node.props.children === 'managedVectorPause')
  const stop = nodes.find((node) => node.type === 'button' && node.props.children === 'managedVectorStop')
  assert.ok(pause && stop, 'pause/stop buttons missing')
  await pause.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(rpcCalls.some((call) => call.endpoint === 'installLocalVectorRuntime' && call.payload?.action === 'pause'))
})

test('migration with unknown total renders indeterminate native progress', async (t) => {
  const { tree, nodes } = await renderVectorSettings(t, {
    settings: { memoryBackend: 'api', vectorSource: 'local' },
    localVector: { catalog: [], installations: {}, vector: { pending: { report: { progress: { completed: 0, total: 0, generation: 4, stage: 'preparing' } } } } },
  })
  const progress = nodes.filter((node) => node.type === 'progress')
  assert.equal(progress.length, 1)
  assert.equal(progress[0].props.value, undefined, 'unknown work must not look complete')
  assert.equal(progress[0].props.max, 1)
  assert.match(treeText(tree), /managedVectorGeneration 4/)
  assert.ok(!treeText(tree).includes('NaN'))
})

test('switch waits for two clicks, reports in-flight work, and keeps a failed operation visible', async (t) => {
  let finish
  const response = new Promise(resolve => { finish = resolve })
  const view = await renderVectorSettings(t, {
    settings: { memoryBackend: 'api', vectorSource: 'local' },
    localVector: {
      ...VECTOR_CATALOG_FIXTURE,
      runtime: { status: 'installed', ready: true, path: 'runtime' },
      vector: { requested: { catalogId: 'fixture-installed' }, active: { catalogId: 'old-model' } },
    },
  }, { switchLocalVectorProfile: () => response })
  const button = current => current.nodes.find(node => node.type === 'button' && node.props.title === 'managedVectorSwitch')
  await button(view).props.onClick()
  assert.equal(view.rpcCalls.filter(call => call.endpoint === 'switchLocalVectorProfile').length, 0)
  const armed = await view.rerender()
  assert.equal(button(armed).props.children, 'confirmAction')
  const operation = button(armed).props.onClick()
  const waiting = await view.rerender()
  assert.equal(button(waiting).props.disabled, true)
  assert.ok(waiting.nodes.some(node => node.props?.role === 'status' && treeText(node).includes('managedVectorStatus: managedVectorSwitch')))
  assert.match(treeText(waiting.tree), /managedVectorPrerequisites/)
  finish({ ok: false, error: { code: 'LOCAL_VECTOR_RUNTIME_UNAVAILABLE', message: 'a verified managed runtime is required before switching local embeddings' } })
  await operation
  const failed = await view.rerender()
  assert.equal(button(failed).props.disabled, false)
  assert.ok(failed.nodes.some(node => node.props?.role === 'alert' && treeText(node).includes('verified managed runtime')))
  assert.match(treeText(failed.tree), /old-model/)
  assert.match(treeText(failed.tree), /managedVectorRequested/)
  const switches = view.rpcCalls.filter(call => call.endpoint === 'switchLocalVectorProfile')
  assert.equal(switches.length, 1)
  assert.equal(switches[0].payload.id, 'fixture-installed')
  assert.equal(switches[0].payload.force, false, 'a different requested model rebuilds without forcing the active space')
})

test('an active installed model exposes force rebuild without a requested profile', async (t) => {
  const view = await renderVectorSettings(t, {
    settings: { memoryBackend: 'api', vectorSource: 'local' },
    localVector: {
      ...VECTOR_CATALOG_FIXTURE,
      runtime: { status: 'installed', ready: true, path: 'runtime' },
      vector: { active: { catalogId: 'fixture-installed', generation: 1 }, requested: null, pending: null },
    },
  }, { switchLocalVectorProfile: () => ({ ok: true }) })
  const button = current => current.nodes.find(node => node.type === 'button' && node.props.title === 'managedVectorSwitch')
  assert.ok(button(view), 'the current active model must remain rebuildable')
  assert.equal(button(view).props.disabled, false, 'a legacy requested=active marker must not grey out the rebuild action')
  await button(view).props.onClick()
  const armed = await view.rerender()
  await button(armed).props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  const switches = view.rpcCalls.filter(call => call.endpoint === 'switchLocalVectorProfile')
  assert.equal(switches.length, 1)
  assert.equal(switches[0].payload.id, 'fixture-installed')
  assert.equal(switches[0].payload.force, true)
})

test('pending vector writes automatically rebuild the active model without another click', async (t) => {
  const view = await renderVectorSettings(t, {
    settings: { memoryBackend: 'api', vectorSource: 'local' },
    localVector: {
      ...VECTOR_CATALOG_FIXTURE,
      runtime: { status: 'installed', ready: true, path: 'runtime' },
      vector: {
        active: { catalogId: 'fixture-installed', fingerprint: 'active-fingerprint', generation: 3 },
        requested: null,
        pending: null,
        pendingWrites: 2,
        missingLibraries: [],
      },
    },
  }, { switchLocalVectorProfile: () => ({ ok: true }) })
  const rendered = await view.rerender()
  const autoEffect = rendered.effects.at(-1)
  assert.ok(autoEffect, 'the managed vector panel must schedule automatic repair')
  autoEffect.fn()
  await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 0))
  const switches = view.rpcCalls.filter(call => call.endpoint === 'switchLocalVectorProfile')
  assert.equal(switches.length, 1, 'repair starts automatically instead of waiting for a manual button click')
  assert.equal(switches[0].payload.id, 'fixture-installed')
  assert.equal(switches[0].payload.force, true)
  assert.equal(switches[0].payload.confirmed, true)
})

test('pending manifests show verification and size reasons; persisted migration failures remain visible', async (t) => {
  const { tree, nodes } = await renderVectorSettings(t, {
    settings: { memoryBackend: 'api', vectorSource: 'local' },
    localVector: {
      ...VECTOR_CATALOG_FIXTURE,
      installations: { ...VECTOR_CATALOG_FIXTURE.installations, 'fixture-pending': { status: 'absent' } },
      vector: { pending: { status: 'failed', error: {
        code: 'VECTOR_SYNC_FAILED',
        message: 'cannot list shadow database',
        failedItems: [{ itemId: 'mem-failed-1', code: 'VECTOR_READBACK_FAILED', message: 'committed item is missing from shadow' }],
      } } },
    },
  })
  assert.match(treeText(tree), /managedVectorSizePending/)
  assert.match(treeText(tree), /managedVectorPending/)
  assert.match(treeText(tree), /SHA-256 pending/)
  assert.ok(treeText(tree).includes('managedVectorSizePending'), 'pending artifacts must not display a guessed byte count')
  assert.equal(nodes.filter(node => node.type === 'button' && node.props.title === 'managedVectorDownload').length, 1)
  assert.ok(nodes.some(node => node.props?.role === 'alert' && treeText(node).includes('cannot list shadow database')))
  // 重建失败必须说清是哪一条、为什么：只报"未覆盖全部记忆"根本没法修。
  const failedText = treeText(tree)
  assert.match(failedText, /mem-failed-1/)
  assert.match(failedText, /VECTOR_READBACK_FAILED/)
  assert.match(failedText, /committed item is missing from shadow/)
})

test('a finished rebuild reads as switched, not as a running progress bar', async (t) => {
  const { tree } = await renderVectorSettings(t, {
    settings: { memoryBackend: 'api', vectorSource: 'local' },
    localVector: {
      ...VECTOR_CATALOG_FIXTURE,
      runtime: { status: 'installed', ready: true, path: 'runtime' },
      vector: {
        active: { catalogId: 'fixture-installed', generation: 1, fingerprint: '47511436abcdef', lastMigration: { committed: 8, total: 8, generation: 1 } },
        indexed: { global: ['a', 'b'], lib: ['c', 'd', 'e'] },
      },
    },
  })
  const text = treeText(tree)
  assert.match(text, /vectorStageCommitted/)
  assert.match(text, /vectorSwitchDoneHint/)
  assert.doesNotMatch(text, /managedVectorRebuilding/, 'a committed generation must not keep the running label')
  assert.match(text, /vectorRouteLocal/, 'the header must say which route recall uses')
  assert.match(text, /vectorIndexedNow/, 'the card must show the live indexed count, not only the switch snapshot')
  assert.match(text, /vectorIndexedNow 5 vectorIndexedUnit/, 'two global + three library ids')
})

test('API vector settings render provider fields and hide the managed local catalog', async (t) => {
  const { tree, nodes } = await renderVectorSettings(t, {
    settings: { memoryBackend: 'api', vectorSource: 'api' },
    memuConfig: { source: 'api', provider: 'jina', model: 'fixture-api-model', baseUrl: 'https://example.invalid/v1', hasKey: true },
    summaryConfig: { model: 'fixture-summary-model' },
    localVector: VECTOR_CATALOG_FIXTURE,
  })
  const text = treeText(tree)
  for (const visible of ['vectorSourceApi', 'provider', 'model', 'baseUrl', 'apiKey']) {
    assert.ok(text.includes(visible), visible + ' did not render')
  }
  assert.ok(!text.includes('summaryModel'), 'retired summaryModel controls must not render')
  assert.ok(nodes.some((node) => node.type === 'select' && node.props.value === 'jina'))
  assert.ok(nodes.some((node) => node.type === 'input' && node.props.value === 'fixture-api-model'))
  assert.ok(nodes.some((node) => node.type === 'input' && node.props.value === 'https://example.invalid/v1'))
  assert.equal(nodes.filter((node) => node.type === 'input' && node.props.type === 'password').length, 1)
  assert.ok(!text.includes('Fixture Download Model'))
  assert.ok(!text.includes('managedVectorDownload'))
  assert.ok(!nodes.some((node) => node.type === 'progress'))
})

// 日志行的三档视觉状态。真实读数里整理超时记的是 level=warn + ok=false
//（application/consolidation-execution-service.js 的超时路径），所以「只看 level==='error'」会把它显示成正常行——
// 用户看到的就是「失败长得好普通」。这条钉的是行为：哪一行该红、哪一行该橙、
// 哪一行什么都不该标。
test('failed and degraded activity rows are visually distinguished from normal rows', async () => {
  const failed = {
    id: 'act-failed', at: '2026-11-02T07:58:29.775Z', kind: 'consolidate', level: 'warn',
    scope: 'private', sessionId: 'session-abcdef', libraryId: 'lib-1', ok: false,
    message: '整理超时 · 空闲 · fork f-7535be · timeout：consolidation timed out after 180s', detail: null, refs: [],
  }
  const degraded = {
    id: 'act-degraded', at: '2026-11-02T07:59:00.000Z', kind: 'vector', level: 'warn',
    scope: 'private', sessionId: 'session-abcdef', libraryId: 'lib-1',
    message: '向量未激活，写入已降级为索引+引擎', detail: { reason: 'no active vector generation' }, refs: [],
  }
  const normal = {
    id: 'act-normal', at: '2026-11-02T08:02:40.988Z', kind: 'consolidate', level: 'info',
    scope: 'private', sessionId: 'session-abcdef', libraryId: 'lib-1',
    message: '整理完成 · 空闲 · fork 1-2b16be · 索引 +1', detail: null, refs: [],
  }
  const ctx = fakeCtx({
    answers: { getActivityLog: { events: [failed, degraded, normal], stats: { total: 3, capped: 2000, bytes: 1024 } } },
  })
  globalThis.__dshMemuExports.apply(ctx)
  const settings = registrations.filter((r) => r.slot === 'settings.section').pop()
  const first = await renderPage(settings.component, { ctx, t: (key) => key }, undefined, { remount: true })
  collectPageHook()
  for (const effect of first.effects) effect.fn()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const mid = await renderPage(settings.component, { ctx, t: (key) => key }, 11)
  for (const effect of mid.effects) effect.fn()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const { tree } = await renderPage(settings.component, { ctx, t: (key) => key }, 11)
  const rows = new Map()
  const labels = []
  walkNodes(tree, (node) => {
    if (typeof node.props?.key === 'string' && node.props.key.startsWith('act-')) rows.set(node.props.key, node.props)
    if (node.props?.children === 'logStateFailed' || node.props?.children === 'logDegraded') labels.push(node.props)
  })
  assert.equal(rows.size, 3, 'the log page rendered none of the fixture rows')
  assert.match(String(rows.get('act-failed')?.className), /dshm-logrow is-failed/, 'the timeout row must carry the failed state class')
  assert.match(String(rows.get('act-degraded')?.className), /dshm-logrow is-degraded/, 'a fallback-path row is degraded, not failed')
  assert.equal(rows.get('act-normal')?.className, 'dshm-logrow', 'normal rows must not pick up any state class')
  assert.ok(labels.some((props) => props.children === 'logStateFailed'), 'the failed row needs a 失败 label, not only colour')
  assert.ok(labels.some((props) => props.children === 'logDegraded'), 'degraded rows need their own word')
  assert.ok(labels.every((props) => typeof props.title === 'string' && props.title.length > 0), 'every state tag must explain itself on hover')
})

test('clicking the API source tab sends the explicit setEmbeddingSource RPC only', async (t) => {
  const { nodes, rpcCalls } = await renderVectorSettings(t, {
    settings: { memoryBackend: 'api', vectorSource: 'local' },
    localVector: VECTOR_CATALOG_FIXTURE,
  })
  const apiTab = nodes.filter((node) => node.type === 'button' && node.props.children === 'vectorSourceApi')
  assert.equal(apiTab.length, 1)
  assert.equal(apiTab[0].props['aria-selected'], false)
  assert.equal(apiTab[0].props.disabled, false)
  assert.equal(rpcCalls.filter((call) => call.endpoint === 'setEmbeddingSource').length, 0)
  await apiTab[0].props.onClick()
  assert.deepEqual(rpcCalls.filter((call) => call.endpoint === 'setEmbeddingSource'), [
    { path: '/dsh-memu-memory', endpoint: 'setEmbeddingSource', payload: { source: 'api' } },
  ])
  assert.ok(!rpcCalls.some((call) => /downloadLocalVector|selectLocalVector|switchLocalVector/.test(call.endpoint)))
})

test('the log page renders rows with copy, download and locate actions', async () => {
  const event = {
    id: 'act-fixture', at: '2026-10-30T03:00:00.000Z', kind: 'consolidate', level: 'warn',
    scope: 'private', sessionId: 'session-abcdef', libraryId: 'lib-1',
    message: '整理超时：fork 已停止', detail: { timedOut: true, childId: 'memu-consolidate-x' }, refs: [], ok: false,
  }
  const check = {
    id: 'act-check', at: '2026-10-30T03:05:00.000Z', kind: 'check', level: 'info',
    scope: 'private', sessionId: 'session-abcdef', libraryId: 'lib-1',
    message: '主动检查跳过 · score 0.12 · large-transcript-thin · 空闲 40 分钟 · 会话 5913 事件',
    detail: { reason: 'large-transcript-thin', score: 0.12, parts: { human: 0.33, content: 0.01, tool: 0 } }, refs: [], ok: false,
  }
  const ctx = fakeCtx({
    answers: { getActivityLog: { events: [event, check], stats: { total: 2, capped: 2000, bytes: 1024 } } },
  })
  globalThis.__dshMemuExports.apply(ctx)
  const settings = registrations.filter((r) => r.slot === 'settings.section').pop()
  const first = await renderPage(settings.component, { ctx, t: (key) => key }, undefined, { remount: true })
  collectPageHook()
  for (const effect of first.effects) effect.fn()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
  // The log page's own effect only exists once that page renders, so it needs one
  // more render + effect pass before the data is in the hook.
  const mid = await renderPage(settings.component, { ctx, t: (key) => key }, 11)
  for (const effect of mid.effects) effect.fn()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
  const { tree } = await renderPage(settings.component, { ctx, t: (key) => key }, 11)
  const text = treeText(tree)
  assert.match(text, /整理超时/)
  assert.match(text, /logCopyAll/)
  assert.match(text, /logDownload/)
  assert.match(text, /logLocate/, 'a row with a library id offers the correction entry point')
  assert.match(text, /pageLogs/)
  assert.match(text, /logKindCheck/, 'the activity log labels wake-up checks')
  assert.match(text, /large-transcript-thin/, 'the check row keeps its reason and score visible')
})

test('the memory wall global block bulk-archives and the drawer deletes global entries two-step', async () => {
  const rpcCalls = []
  const ctx = fakeCtx({ rpcCalls })
  const originalGetState = RPC_ANSWERS.getState
  const originalSettingsState = RPC_ANSWERS.getSettingsState
  const loaded = {
    ...EMPTY_STATE,
    libraries: [{ id: 'lib-1', name: 'demo', scopeKey: '/proj/demo', privateCount: 0 }],
  }
  RPC_ANSWERS.getState = loaded
  RPC_ANSWERS.getSettingsState = loaded
  RPC_ANSWERS.browseWall = {
    total: 2,
    items: [
      { id: 'mem-g-active', libraryId: null, libraryName: 'global', title: 'global active', preview: 'active body', layer: 'long_term', status: 'active', source: 'inferred', decay: 0.5, tags: [] },
      { id: 'mem-g-archived', libraryId: null, libraryName: 'global', title: 'global archived', preview: 'archived body', layer: 'long_term', status: 'archived', source: 'inferred', decay: 0.5, tags: [] },
    ],
  }
  RPC_ANSWERS.listGlobal = {
    files: [
      { id: 'mem-g-active', title: 'global active', content: 'active body', status: 'active', domain: 'general' },
      { id: 'mem-g-archived', title: 'global archived', content: 'archived body', status: 'archived', domain: 'general' },
    ],
  }
  RPC_ANSWERS.archiveMemory = { id: 'mem-g-active', entry: { status: 'archived' } }
  RPC_ANSWERS.deleteMemory = { id: 'mem-g-archived', libraryId: null, deleted: true }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
  // harness 的 hook 游标是全局的：同一棵树只能展开一次，二次 walk 会把子组件
  // 的 useState 重新初始化。所以每次 renderPage 后只 walk 一遍，收齐所有节点。
  const collect = (tree) => {
    const labels = new Map()
    const cards = []
    const tabs = []
    walkNodes(tree, (node) => {
      if (typeof node.type === 'function' && typeof node.props?.children === 'string' && !labels.has(node.props.children)) {
        labels.set(node.props.children, node)
      }
      if (node.type === 'button' && String(node.props?.className || '').includes('dshm-wall-item')) cards.push(node)
      if (node.type === 'button' && node.props?.role === 'tab') tabs.push(node)
    })
    return { labels, cards, tabs }
  }
  try {
    globalThis.__dshMemuExports.apply(ctx)
    const settings = registrations.filter((r) => r.slot === 'settings.section').pop()
    const props = { ctx, t: (key) => key }
    const first = await renderPage(settings.component, props, undefined, { remount: true })
    collectPageHook()
    for (const effect of first.effects) effect.fn()
    await tick(); await tick()
    let view = collect((await renderPage(settings.component, props, 9)).tree)
    for (const effect of effects) effect.fn()
    await tick(); await tick()
    view = collect((await renderPage(settings.component, props, 9)).tree)

    // 切到全局块：多选开关必须存在（旧版全局块没有）。
    const scopeTab = view.tabs.find((node) => String(node.props?.children || '').startsWith('wallScopeGlobal'))
    assert.ok(scopeTab, 'the global scope tab did not render')
    scopeTab.props.onClick()
    view = collect((await renderPage(settings.component, props, 9)).tree)
    assert.ok(view.labels.has('multiSelect'), 'the global block offers multi-select')
    view.labels.get('multiSelect').props.onClick()
    view = collect((await renderPage(settings.component, props, 9)).tree)
    assert.equal(view.cards.length, 1, 'the active pool shows the active global card')
    view.cards[0].props.onClick()
    view = collect((await renderPage(settings.component, props, 9)).tree)
    assert.ok(view.labels.has('archive (1)'), 'selecting one global card arms the bulk archive button')
    view.labels.get('archive (1)').props.onClick()
    await tick(); await tick()
    const archived = rpcCalls.filter((call) => call.endpoint === 'archiveMemory')
    assert.equal(archived.length, 1)
    assert.equal(archived[0].payload.scope, 'global')
    assert.equal(archived[0].payload.id, 'mem-g-active')
    assert.equal(archived[0].payload.libraryId, undefined, 'global bulk writes never name a private library')

    // 已归档池开抽屉：恢复与两段删除都在，删除第一段只武装、第二段才发请求。
    view = collect((await renderPage(settings.component, props, 9)).tree)
    view.labels.get('wallMultiExit').props.onClick()
    view = collect((await renderPage(settings.component, props, 9)).tree)
    const archivedTab = view.tabs.find((node) => String(node.props?.children || '').startsWith('browseArchivedTab'))
    archivedTab.props.onClick()
    view = collect((await renderPage(settings.component, props, 9)).tree)
    for (const effect of effects) effect.fn()
    await tick(); await tick()
    view = collect((await renderPage(settings.component, props, 9)).tree)
    assert.equal(view.cards.length, 1)
    view.cards[0].props.onClick()
    await tick(); await tick()
    view = collect((await renderPage(settings.component, props, 9)).tree)
    assert.ok(view.labels.has('restore'), 'the archived global drawer offers restore')
    assert.ok(view.labels.has('deleteForever'), 'the archived global drawer offers permanent delete')
    assert.ok(!view.labels.has('save'), 'global content stays curator-written')
    view.labels.get('deleteForever').props.onClick()
    view = collect((await renderPage(settings.component, props, 9)).tree)
    assert.equal(rpcCalls.filter((call) => call.endpoint === 'deleteMemory').length, 0, 'the first click only arms')
    assert.ok(view.labels.has('confirmDelete'))
    view.labels.get('confirmDelete').props.onClick()
    await tick(); await tick()
    const deleted = rpcCalls.filter((call) => call.endpoint === 'deleteMemory')
    assert.equal(deleted.length, 1)
    assert.equal(deleted[0].payload.scope, 'global')
    assert.equal(deleted[0].payload.id, 'mem-g-archived')
    assert.equal(deleted[0].payload.confirmed, true)
  } finally {
    RPC_ANSWERS.getState = originalGetState
    RPC_ANSWERS.getSettingsState = originalSettingsState
    delete RPC_ANSWERS.browseWall
    delete RPC_ANSWERS.listGlobal
    delete RPC_ANSWERS.archiveMemory
    delete RPC_ANSWERS.deleteMemory
  }
})

test('the memory wall filters by domain and names every card domain', async () => {
  const rpcCalls = []
  const ctx = fakeCtx({ rpcCalls })
  const originalGetState = RPC_ANSWERS.getState
  const originalSettingsState = RPC_ANSWERS.getSettingsState
  const loaded = {
    ...EMPTY_STATE,
    libraries: [{ id: 'lib-1', name: 'demo', scopeKey: '/proj/demo', privateCount: 2 }],
  }
  RPC_ANSWERS.getState = loaded
  RPC_ANSWERS.getSettingsState = loaded
  RPC_ANSWERS.browseWall = {
    total: 2,
    domains: ['coding', 'rp'],
    items: [
      { id: 'mem-rp', libraryId: 'lib-1', libraryName: 'demo', title: '约定的日子', preview: 'p', layer: 'long_term', status: 'active', source: 'user_said', decay: 0.5, tags: [], domain: 'rp' },
      { id: 'mem-code', libraryId: 'lib-1', libraryName: 'demo', title: '部署窗口', preview: 'p', layer: 'long_term', status: 'active', source: 'inferred', decay: 0.4, tags: [], domain: 'coding' },
    ],
  }
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  // harness 的 hook 游标是全局的：同一棵树只能展开一次，二次 walk 会把子组件的
  // useState 重新初始化。所以每轮 render 只走一遍，把要的东西一次收齐。
  const collect = (tree) => {
    const found = { select: null, domainTags: [], cards: 0 }
    walkNodes(tree, (node) => {
      if (node.type === 'select' && node.props?.['aria-label'] === 'wallFilterDomain' && !found.select) found.select = node
      if (node.type === 'span' && node.props?.title === 'wallDomainHint') found.domainTags.push(String(node.props?.children ?? ''))
      if (node.type === 'button' && String(node.props?.className || '').includes('dshm-wall-item')) found.cards += 1
    })
    const values = []
    const visit = (value) => {
      if (Array.isArray(value)) { value.forEach(visit); return }
      if (value && value.type === 'option') values.push(String(value.props?.value ?? ''))
    }
    if (found.select) visit([].concat(found.select.props?.children ?? []))
    found.values = values
    return found
  }
  try {
    globalThis.__dshMemuExports.apply(ctx)
    const settings = registrations.filter((r) => r.slot === 'settings.section').pop()
    const props = { ctx, t: (key) => key }
    const first = await renderPage(settings.component, props, undefined, { remount: true })
    collectPageHook()
    for (const effect of first.effects) effect.fn()
    await settle()
    let view = collect((await renderPage(settings.component, props, 9)).tree)
    for (const effect of effects) effect.fn()
    await settle()
    view = collect((await renderPage(settings.component, props, 9)).tree)

    assert.ok(view.select, 'the wall renders a domain filter')
    assert.equal(view.cards, 2, 'both wall cards rendered')
    assert.deepEqual(view.values, ['', 'coding', 'rp'], 'the filter offers every domain the server reported')
    assert.deepEqual(view.domainTags.sort(), ['dmCoding', 'dmRp'], 'each card names the domain it came from')

    view.select.props.onChange({ target: { value: 'rp' } })
    view = collect((await renderPage(settings.component, props, 9)).tree)
    for (const effect of effects) effect.fn()
    await settle()
    const asked = rpcCalls.filter((call) => call.endpoint === 'browseWall')
    assert.ok(asked.every(call => call.payload.limit === 100), 'wall first pages and filter resets request 100 rows')
    assert.equal(asked[asked.length - 1].payload.domain, 'rp', 'picking a domain asks the server instead of trimming the page in the browser')
    view = collect((await renderPage(settings.component, props, 9)).tree)
    assert.deepEqual(view.domainTags, [], 'once filtered, cards stop repeating the same domain')
    assert.equal(view.select.props.value, 'rp', 'the filter keeps what the reader picked')
  } finally {
    RPC_ANSWERS.getState = originalGetState
    RPC_ANSWERS.getSettingsState = originalSettingsState
    delete RPC_ANSWERS.browseWall
  }
})

// better-sidebar keeps one panel per conversation and stays mounted while the
// reader switches between them, so "the conversation on screen" is not the
// conversation a panel belongs to. Deriving the session from that live store let
// a panel paint one conversation's switches while writing another's: the reader
// turned private memory off, the panel answered "on" after the next refresh, and
// the conversation they were actually chatting in kept injecting memory. The tab
// body has to follow the scope better-sidebar hands it.
test('the better-sidebar memory tab writes to the conversation its tab belongs to', async () => {
  const rpcCalls = []
  let tabComponent = null
  const better = {
    registerTab: (descriptor) => {
      if (descriptor?.id?.endsWith(':memory-better')) tabComponent = descriptor.component
      return () => {}
    },
  }
  const sidebarRight = {
    mounted: { subscribe: () => () => {}, getSnapshot: () => 'session-on-screen' },
  }
  const ctx = {
    effect: (fn) => { try { fn() } catch {} },
    locale: { register: () => () => {}, bind: () => (key) => key, get: () => 'zh' },
    connection: {
      rpc: {
        call: async (path, endpoint, payload) => {
          rpcCalls.push({ path, endpoint, payload })
          return { ok: true, value: RPC_ANSWERS[endpoint] ?? {} }
        },
      },
    },
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {}, ids: [] }) } },
    get: (name) => {
      if (name === 'betterSidebar') return better
      if (name === 'sidebarRight') return sidebarRight
      return undefined
    },
    slots: {
      inject: (_name, callback) => callback(pluginScope),
      register: () => () => {},
    },
    inject: (deps, callback) => {
      if (Array.isArray(deps) && deps.includes('betterSidebar')) callback(pluginScope)
    },
  }
  // The tab registers through the injected plugin scope, not through ctx itself.
  const pluginScope = {
    effect: (fn) => { try { return fn() } catch { return undefined } },
    register: () => () => {},
    inject: (_name, callback) => callback(pluginScope),
    get: (name) => ctx.get(name),
  }

  globalThis.__dshMemuExports.apply(ctx)
  assert.ok(tabComponent, 'the better-sidebar tab was not registered')

  // better-sidebar calls the registered component with its own props; follow the
  // returned element one level so the panel body's hooks actually run.
  const hostProps = {
    ctx,
    t: (key) => key,
    scope: { sessionId: 'session-of-this-tab', cwd: '/proj/demo' },
    tab: { id: 'tab-1', type: 'dsh-memu-memory:memory-better' },
    visible: true,
  }
  const element = tabComponent(hostProps)
  assert.equal(typeof element?.type, 'function', 'the tab body must be a component')
  assert.equal(element.props?.scope?.sessionId, 'session-of-this-tab', 'the tab scope must reach the panel body')
  const body = element.type(element.props)
  assert.equal(typeof body?.type, 'function', 'the tab body must render the memory panel')
  const rendered = await renderPage(body.type, body.props, undefined, { remount: true })
  for (const effect of rendered.effects) effect.fn()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))

  const sidebarCalls = rpcCalls.filter((call) => call.endpoint === 'getSidebarState')
  const asked = sidebarCalls.map((call) => call.payload?.sessionId)
  assert.ok(asked.includes('session-of-this-tab'), 'the panel must read the conversation its tab belongs to')
  assert.ok(!asked.includes('session-on-screen'), 'the on-screen conversation must not override the tab scope')
  assert.ok(sidebarCalls.every((call) => call.payload?.limit === 60), 'the sidebar explicitly requests at most 60 preview rows')
})

// 首帧不许断言：数据还没回来时，`binding` 为 null 既可能是「真的没绑定」也可能是
// 「还没查」。旧代码在这时画「初始化记忆」卡，读者看到的就是「进去先显示没有记忆，
// 过一会儿才加载出来」。这条钉住：未加载就只画加载中；数据到了才画真实开关。
test('the sidebar paints loading before it may claim the conversation has no memory', async () => {
  const rpcCalls = []
  let paneComponent = null
  const pluginScope = {
    effect: (fn) => { try { return fn() } catch { return undefined } },
    inject: (_name, callback) => callback(pluginScope),
    get: () => undefined,
    sidebarRightTabs: { register: () => () => {} },
  }
  const ctx = {
    effect: (fn) => { try { fn() } catch {} },
    locale: { register: () => () => {}, bind: () => (key) => key, get: () => 'zh' },
    connection: {
      rpc: {
        call: async (path, endpoint, payload) => {
          rpcCalls.push({ path, endpoint, payload })
          return { ok: true, value: RPC_ANSWERS[endpoint] ?? {} }
        },
      },
    },
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {}, ids: [] }) } },
    get: () => undefined,
    slots: {
      inject: (_name, callback) => callback(pluginScope),
      register: (spec, component) => {
        if (spec?.name === 'sidebar.right.pane.tab') paneComponent = component
        return () => {}
      },
    },
    inject: (deps, callback) => {
      if (Array.isArray(deps) && deps.includes('sidebarRightTabs')) callback(pluginScope)
    },
  }
  globalThis.__dshMemuExports.apply(ctx)
  assert.ok(paneComponent, 'the native sidebar tab body was not registered')

  const props = { ctx, t: (key) => key, sessionId: 'probe-session' }
  const hostElement = paneComponent(props)
  const first = await renderPage(hostElement.type, hostElement.props, undefined, { remount: true })
  const firstText = treeText(first.tree)
  assert.match(firstText, /loading/, 'the first frame says it is loading')
  assert.ok(!firstText.includes('initMemory'), 'and it does not offer to initialise a library it has not looked for yet')
  assert.ok(!firstText.includes('noPrivate'), 'nor claim the conversation has no memories')

  for (const effect of first.effects) effect.fn()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
  const second = await renderPage(hostElement.type, hostElement.props)
  const secondText = treeText(second.tree)
  assert.ok(secondText.includes('usePrivate'), 'once the data lands the real switches are painted')
  assert.ok(!secondText.includes('initMemory'), 'a bound conversation never shows the init card')
})

// 首查失败时不能停在骨架屏：骨架屏唯一的定时通道（useMemoryBeat）在首查成功前不轮询，
// 失败之后就再没人叫醒它。面板必须落成一张带「重试」的错误卡。
test('a failed first fetch turns into a retry card, not an endless skeleton', async () => {
  let paneComponent = null
  const pluginScope = {
    effect: (fn) => { try { return fn() } catch { return undefined } },
    inject: (_name, callback) => callback(pluginScope),
    get: () => undefined,
    sidebarRightTabs: { register: () => () => {} },
  }
  const ctx = {
    effect: (fn) => { try { fn() } catch {} },
    locale: { register: () => () => {}, bind: () => (key) => key, get: () => 'zh' },
    connection: {
      rpc: {
        call: async (_path, endpoint) => {
          if (endpoint === 'getSidebarState') throw new Error('boom: state unavailable')
          return { ok: true, value: RPC_ANSWERS[endpoint] ?? {} }
        },
      },
    },
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {}, ids: [] }) } },
    get: () => undefined,
    slots: {
      inject: (_name, callback) => callback(pluginScope),
      register: (spec, component) => {
        if (spec?.name === 'sidebar.right.pane.tab') paneComponent = component
        return () => {}
      },
    },
    inject: (deps, callback) => {
      if (Array.isArray(deps) && deps.includes('sidebarRightTabs')) callback(pluginScope)
    },
  }
  globalThis.__dshMemuExports.apply(ctx)
  assert.ok(paneComponent, 'the native sidebar tab body was not registered')

  const props = { ctx, t: (key) => key, sessionId: 'probe-session' }
  const hostElement = paneComponent(props)
  const first = await renderPage(hostElement.type, hostElement.props, undefined, { remount: true })
  for (const effect of first.effects) effect.fn()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))

  const text = treeText((await renderPage(hostElement.type, hostElement.props)).tree)
  assert.ok(text.includes('boom: state unavailable'), 'the failure is named on the panel')
  assert.ok(text.includes('settingsRetry'), 'and there is a retry control, so it cannot be stuck')
  assert.ok(!text.includes('initMemory'), 'a failed read must not be reported as "no memory library"')
})

// Snapshot-change, duplicate-page and observer behavior lives in client-pagination.test.mjs.

// Exercise the real async closures with controlled replies, without mounting unrelated hooks.
function reviewClientClosure(start, end, dependencies, callback = false) {
  const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const from = source.lastIndexOf(start)
  assert.ok(from >= 0, start)
  const to = source.indexOf(end, from + start.length)
  assert.ok(to > from, end)
  return new Function(...Object.keys(dependencies), 'return ' + source.slice(from + start.length, to).trim().replace(/;$/, '') + (callback ? '\n}' : ''))(...Object.values(dependencies))
}

test('wall paging uses shared snapshot controls instead of draining a background stream', () => {
  const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const wall = source.slice(source.indexOf('    function MemoryWallPanel('), source.indexOf('    function LexiconPanel('))
  assert.match(wall, /useMemoryPages\(\{ call, method: 'browseWall'/)
  assert.match(wall, /h\(MemoryPageMore, \{ pager, loaded: items.length, t \}\)/)
  assert.ok(!wall.includes('const stream ='), 'the wall cannot loop through all pages on mount')
})

function reviewRefresh(sessionId, overrides = {}) {
  return reviewClientClosure('const refresh = React.useCallback(', '      }, [call, sessionId])', {
    sessionId, currentSession: { current: sessionId }, refreshRequest: { current: 0 },
    call: async () => ({ private: { crossLibrary: true, items: [] } }),
    setState: () => {}, setPrivateFiles: () => {}, setGlobalFiles: () => {},
    markerRef: { current: null }, sidebarMarker: () => 'marker', setError: () => {},
    setLoadFailed: () => {}, setLoadedFor: () => {}, ...overrides,
  }, true)
}

function curationSubmit(overrides = {}) {
  const owner = overrides.curationOwner || { key: 'selection-a' }
  return reviewClientClosure('const startSelectedCuration = ', '      const setSetting = ', {
    curationOwner: owner, curationSelection: { current: owner }, curationPending: { current: false },
    curationParent: '', sessions: [{ id: 'first-live', live: true }, { id: 'chosen-live', live: true }, { id: 'cold', live: false }],
    selected: ['source-only'], setBusy() {}, setError() {}, setJob() {}, setSelected() {}, refresh: async () => {},
    t: key => key, call: async () => ({ id: 'job', status: 'running' }), ...overrides,
  })
}

test('global curation requires an explicitly selected live executor separate from its sources', async () => {
  const calls = [], errors = []
  const deps = { call: async (method, payload) => { calls.push({ method, payload }); return { id: 'job' } }, setError: error => errors.push(error) }
  await curationSubmit(deps)()
  await curationSubmit({ ...deps, curationParent: 'cold' })()
  assert.equal(calls.length, 0, 'neither an empty nor an offline executor falls back to the first live session')
  assert.deepEqual(errors, ['curationExecutorPick', 'curationExecutorPick'])
  await curationSubmit({ ...deps, curationParent: 'chosen-live' })()
  assert.deepEqual(calls, [{ method: 'generateGlobal', payload: { sessionId: 'chosen-live', sessionIds: ['source-only'] } }])
})

test('queued global curation captures executor and sources and cannot clear a later selection', async () => {
  let release
  const reply = new Promise(resolve => { release = resolve }), calls = [], published = []
  const owner = { key: 'selection-a' }, selection = { current: owner }, pending = { current: false }, sources = ['source-only']
  const submit = curationSubmit({ curationParent: 'chosen-live', selected: sources, curationOwner: owner, curationSelection: selection, curationPending: pending,
    call: (method, payload) => { calls.push({ method, payload }); return reply }, setJob: value => published.push(value),
    setSelected: value => published.push(value), refresh: async () => published.push('refresh') })
  const saving = submit()
  await submit()
  sources.push('later-source'); selection.current = { key: 'selection-a' }
  release({ id: 'old-job' }); await saving
  assert.deepEqual(calls, [{ method: 'generateGlobal', payload: { sessionId: 'chosen-live', sessionIds: ['source-only'] } }])
  assert.deepEqual(published, [], 'the previous executor completion does not overwrite the new source draft or job')
  assert.equal(pending.current, false)
})

test('a stale curation submit or error cannot address a newly selected executor', async () => {
  let reject
  const owner = { key: 'selection-a' }, reply = new Promise((_resolve, no) => { reject = no }), selection = { current: owner }, errors = [], calls = []
  const submit = curationSubmit({ curationParent: 'chosen-live', curationOwner: owner, curationSelection: selection,
    call: (_method, payload) => { calls.push(payload); return reply }, setError: value => errors.push(value) })
  const saving = submit(); selection.current = { key: 'selection-b' }; reject(new Error('old executor failure')); await saving
  await submit()
  assert.equal(calls.length, 1)
  assert.deepEqual(errors, [])
})

test('a late sidebar response cannot publish under a different current conversation', async () => {
  let release
  const reply = new Promise(resolve => { release = resolve })
  const currentSession = { current: 'old' }, refreshRequest = { current: 0 }, writes = []
  const deps = { currentSession, refreshRequest, setState: value => writes.push(value), setLoadedFor: value => writes.push(value) }
  const pending = reviewRefresh('old', { ...deps, call: () => reply })()
  currentSession.current = 'new'
  await reviewRefresh('new', deps)()
  const before = writes.slice()
  release({ private: { crossLibrary: true, items: [] } })
  await pending
  assert.deepEqual(writes, before, 'old data and loadedFor must both be ignored')
  await reviewRefresh('old', { ...deps, call: () => { throw new Error('stale refresh started') } })()
  assert.deepEqual(writes, before)
})

function reviewSetScope(overrides = {}) {
  return reviewClientClosure('const setScope = ', '      const setDomain = ', {
    sessionId: 'old', currentSession: { current: 'old' }, setBusy: () => {},
    call: async () => ({ effective: { useLibrary: true } }), refresh: async () => {},
    setError: () => {}, setNotice: () => {}, t: key => key, ...overrides,
  })
}

test('scope read-back mismatch survives the successful refresh and is logged', async () => {
  let error = '', logged = 0
  const setScope = reviewSetScope({
    call: async method => { if (method === 'logClientEvent') { logged++; return {} } return { effective: { useLibrary: true } } },
    refresh: async () => { error = '' }, setError: value => { error = value },
  })
  await setScope('useLibrary', false)
  assert.match(error, /scopeNotApplied/)
  assert.equal(logged, 1)
})

test('a scope write completed after a session switch cannot start an old refresh', async () => {
  let release, refreshed = 0
  const reply = new Promise(resolve => { release = resolve })
  const currentSession = { current: 'old' }
  const pending = reviewSetScope({ currentSession, call: () => reply, refresh: async () => { refreshed++ } })('useLibrary', false)
  currentSession.current = 'new'
  release({ effective: { useLibrary: true } })
  await pending
  assert.equal(refreshed, 0)
})

test('a failed read-back after a scope write keeps the actual read error', async () => {
  let error = ''
  const setScope = reviewSetScope({
    refresh: async () => { error = 'read-back unavailable'; return false },
    setError: value => { error = value },
  })
  await setScope('useLibrary', true)
  assert.equal(error, 'read-back unavailable')
})
