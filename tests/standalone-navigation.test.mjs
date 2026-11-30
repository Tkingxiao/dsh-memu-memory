import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../lib/webui/standalone.js', import.meta.url), 'utf8')

function shell(language, hash) {
  const events = new Map()
  const labels = { pageLabel: {}, hashLabel: {} }
  const document = {
    documentElement: { dataset: { theme: 'light' }, style: { setProperty() {} } },
    body: { dataset: {} },
    querySelectorAll: () => [], querySelector: () => null,
    getElementById: id => labels[id] || null,
  }
  const window = {
    location: { hash, search: '' }, history: { length: 1 }, scrollY: 0,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener: (name, fn) => events.set(name, fn),
  }
  window.self = window
  window.top = window
  vm.runInNewContext(source, { window, document, navigator: { language }, URLSearchParams, console })
  return { window, document, labels, navigate(hash) { window.location.hash = hash; events.get('hashchange')() } }
}

test('standalone diagnostic navigation keeps the actual page label and document title in both languages', () => {
  for (const [language, diagnostic, help, brand] of [
    ['zh-CN', '诊断', '帮助', 'MemU 记忆'],
    ['en-US', 'Diagnostics', 'Help', 'MemU Memory'],
  ]) {
    const page = shell(language, '#/settings/diagnostics')
    assert.equal(page.labels.pageLabel.textContent, diagnostic)
    assert.equal(page.labels.hashLabel.textContent, '#/settings/diagnostics')
    assert.equal(page.document.title, diagnostic + ' · ' + brand)
    page.navigate('#/settings/help')
    assert.equal(page.labels.pageLabel.textContent, help)
    page.navigate('#/settings/diagnostics')
    assert.equal(page.document.title, diagnostic + ' · ' + brand)
    page.navigate('#/settings/not-a-page')
    assert.equal(page.labels.hashLabel.textContent, '#/settings/memories')
  }
})
