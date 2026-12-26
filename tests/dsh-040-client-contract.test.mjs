import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const packageJson = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const registrations = []
const tabs = []
let bundle = null

const React = {
  createElement: () => null,
  Fragment: Symbol('Fragment'),
  memo: component => component,
  useCallback: fn => fn,
  useEffect() {},
  useLayoutEffect() {},
  useMemo: fn => fn(),
  useRef: value => ({ current: value }),
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
}

globalThis.window = {
  __ModuleLoader__: {
    load(registration) {
      bundle = registration
    },
  },
  addEventListener() {},
  removeEventListener() {},
  location: { href: 'http://127.0.0.1/' },
  navigator: { language: 'zh-CN' },
  open: () => null,
}
globalThis.document = {
  createElement: tag => ({
    tag,
    style: {},
    attrs: {},
    setAttribute(name, value) { this.attrs[name] = value },
    remove() {},
  }),
  querySelector: () => null,
  addEventListener() {},
  removeEventListener() {},
  head: { appendChild() {} },
  body: { appendChild() {}, innerText: '' },
}

await import('../lib/client.js')

test('0.4 client bundle identity and factory satisfy the host module protocol', () => {
  assert.ok(bundle, 'lib/client.js must register through window.__ModuleLoader__.load')
  assert.equal(bundle.id, packageJson.name, 'bundle id must be the package name')
  assert.equal(typeof bundle.factory, 'function')
  const api = bundle.factory(name => {
    if (name === 'react') return React
    throw new Error('unexpected platform module: ' + name)
  })
  assert.equal(typeof api.apply, 'function')
  assert.deepEqual(api.inject, ['slots', 'locale', 'connection', 'sessions'])
})

test('0.4 settings and sidebar registrations use stable public identities', () => {
  const api = bundle.factory(name => {
    if (name === 'react') return React
    throw new Error('unexpected platform module: ' + name)
  })
  const scope = {
    get: () => undefined,
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
  }
  const ctx = {
    ...scope,
    slots: {
      inject(_name, callback) { return callback() },
      register(spec, component) {
        registrations.push({ spec, component })
        return () => {}
      },
    },
    locale: {
      register: () => () => {},
      bind: () => key => key,
    },
    inject(names, callback) {
      if (names.includes('sidebarRightTabs')) callback({
        ...scope,
        sidebarRightTabs: {
          register(definition) {
            tabs.push(definition)
            return () => {}
          },
        },
      })
    },
  }

  api.apply(ctx)
  const settings = registrations.find(row => row.spec.name === 'settings.section')
  const body = registrations.find(row => row.spec.name === 'sidebar.right.pane.tab')
  assert.ok(settings, 'settings.section registration missing')
  assert.equal(settings.spec.id, packageJson.name)
  assert.equal(typeof settings.spec.label, 'function')
  assert.equal(tabs.length, 1)
  assert.ok(body, 'sidebar.right.pane.tab registration missing')
  assert.equal(body.spec.key, tabs[0].id, 'tab body key must equal the registered definition id')
  assert.notEqual(tabs[0].id, tabs[0].kind)
  assert.ok(tabs[0].guide.length > 0)
  assert.ok(tabs[0].guide.every(entry => entry.id && typeof entry.title === 'function'))
  assert.equal(typeof tabs[0].title, 'function')
})
