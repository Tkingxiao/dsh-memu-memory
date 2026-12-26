import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { resolveBrowserLaunchOptions } from './browser-launch.mjs'

// Real shared UI/RPC, synthetic identities and no model/network side effects.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-review-browser-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.MEMU_CONFIG = path.join(home, 'config.env')
const state = await import('../lib/state.js')
const graph = await import('../lib/graph.js')
const { anchorReviewSnapshot, saveAnchorReview } = await import('../lib/auto-link/review-state.js')
const { generateAnchorCandidates } = await import('../lib/auto-link/candidates.js')
const { registerRpc } = await import('../lib/rpc.js')
state.updateSettings({ autoInstallEngine: false, sleepConsolidation: true })
const books = ['Story Workshop', 'Project Notes'].map(name => state.createLibrary({ name, cwd: path.join(home, name) }))
const reviewedIds = []
for (const [i, book] of books.entries()) {
  state.ensureSession('review-browser-' + i, { libraryId: book.id, cwd: path.join(home, book.name) })
  state.setSessionBinding('review-browser-' + i, { title: book.name + ' conversation' })
  const source = graph.createEntity({ libraryId: book.id, name: 'Harbor Lin', kind: 'person' })
  reviewedIds.push(source.id)
  const target = graph.createEntity({ libraryId: book.id, name: 'Harbor Lin Mian', kind: 'person' })
  state.savePrivateIndex(book.id, { entries: {
    'mem-shared': { title: 'Identity at the harbor', content: 'Harbor Lin and Harbor Lin Mian appear in the same scene. Their identities need evidence.',
      domain: 'general', status: 'active', layer: 'long_term', visibility: 'shared', strength: .8,
      links: [{ to: source.id, kind: 'person' }, { to: target.id, kind: 'person' }] },
  } })
  if (!i) graph.holdEntityMergeReview({ libraryId: book.id, ...graph.suggestEntityMerges({ libraryId: book.id }).items[0],
    reason: 'The visible scene does not establish whether these names identify the same person.', confidence: .5 })
  if (!i) {
    const index = state.loadPrivateIndex(book.id)
    for (const [id, content] of [['mem-project-a', 'The project "KiteScope" belongs to the observatory.'],
      ['mem-project-b', 'The project "KiteScope" received a new telescope.']]) {
      index.entries[id] = { title: 'Observatory project', content, domain: 'general', status: 'active', layer: 'long_term', visibility: 'shared' }
    }
    state.savePrivateIndex(book.id, index)
    const storedSource = graph.listEntities({ libraryId: book.id, entityId: source.id }).items[0]
    saveAnchorReview(book.id, anchorReviewSnapshot({ index: state.loadPrivateIndex(book.id), entity: storedSource }), 'hold', Date.now())
  }
}
state.flushState()
const emptyBooks = ['Empty Archive A', 'Empty Archive B'].map(name => state.createLibrary({ name, cwd: path.join(home, name) }))
const allowedBookIds = new Set([...books, ...emptyBooks].map(book => book.id))
let handler, server, browser
registerRpc({ get: key => key === 'sessionQuery' ? {
  listSessions: async () => books.map((book, i) => ({ header: { id: 'review-browser-' + i, cwd: path.join(home, book.name), title: book.name + ' conversation' } })),
  readTitleSnapshots: async () => [],
} : null, logger: console, inject: (_deps, callback) => callback({ effect: fn => fn(), logger: console,
  connection: { requestRejection: () => undefined, authorizeLibrary: async (_req, target) => allowedBookIds.has(target.libraryId) },
  webServer: { register: route => { if (route.path === '/dsh-memu-memory') handler = route.handler; return () => {} } },
}) })
const report = { scenarios: [], pageErrors: [], screenshots: [] }
const output = path.resolve('logs')
const smokeActions = []
const shot = async (page, label) => {
  const file = path.join(output, 'memory-review-' + label + '.png')
  await page.screenshot({ path: file, fullPage: true })
  report.screenshots.push(file)
}
try {
  server = http.createServer((req, res) => { void handler(req, res).catch(error => { console.error(error); res.writeHead(500); res.end('fixture failure') }) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/dsh-memu-memory/ui`
  browser = await chromium.launch(resolveBrowserLaunchOptions({ channelEnv: 'UI_BROWSER_CHANNEL', defaultWindowsChannel: 'msedge' }))
  for (const [locale, width] of [['zh-CN', 1440], ['zh-CN', 390], ['en-US', 1440], ['en-US', 320], ['zh-CN', 1600]]) {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, locale, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.on('pageerror', error => report.pageErrors.push(String(error)))
    await page.goto(base + '#/settings/libraries')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    const form = page.locator('.dshm-session-form')
    await form.locator('select').first().selectOption('review-browser-0')
    await form.locator('.dshm-session-options').waitFor()
    const layout = await form.evaluate(node => {
      const elements = [...node.querySelectorAll('select,button')].filter(item => item.getBoundingClientRect().width)
      const boxes = elements.map(item => { const r = item.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height } })
      const overlaps = boxes.flatMap((a, i) => boxes.slice(i + 1).filter(b => Math.min(a.right, b.right) - Math.max(a.x, b.x) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y) > 1))
      const switchGaps = [...node.querySelectorAll('.dshm-session-switch')].map(row => {
        const label = row.querySelector('span').getBoundingClientRect()
        const toggle = row.querySelector('button').getBoundingClientRect()
        return toggle.left - label.right
      })
      return { overlaps: overlaps.length, within: boxes.every(box => box.x >= 0 && box.right <= innerWidth + 1), width: node.clientWidth, switchGaps }
    })
    assert.equal(layout.overlaps, 0, `${locale}/${width} settings controls overlap`)
    assert.equal(layout.within, true, `${locale}/${width} settings controls escape the screen`)
    assert.ok(layout.switchGaps.length === 2 && layout.switchGaps.every(gap => gap >= 0 && gap <= 12), `${locale}/${width} scope switches must follow their labels`)
    assert.equal(await page.locator('.dshm-library-head').evaluateAll(rows => rows.every(row => {
      const identity = row.querySelector('.dshm-library-identity').getBoundingClientRect()
      return [...row.querySelectorAll('button')].every(button => {
        const r = button.getBoundingClientRect()
        return r.left >= 0 && r.right <= innerWidth + 1 && !(Math.min(r.right, identity.right) - Math.max(r.left, identity.left) > 1
          && Math.min(r.bottom, identity.bottom) - Math.max(r.top, identity.top) > 1)
      })
    })), true, `${locale}/${width} library actions must remain beside or below the library identity`)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await shot(page, `${locale}-${width}-session`)
    await page.goto(base + '#/settings/memories')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    const select = page.locator('.dshm-entity-review-toolbar select')
    await select.waitFor()
    assert.equal(await select.inputValue(), 'all')
    const candidates = page.locator('.dshm-entity-review-card')
    await page.waitForFunction(() => document.querySelectorAll('.dshm-entity-review-card').length === 2)
    assert.equal(await candidates.filter({ visible: true }).count(), 1)
    assert.equal(await page.locator('.dshm-entity-review-auto').getAttribute('open'), null)
    assert.ok((await candidates.first().innerText()).includes('Story Workshop'))
    assert.ok((await candidates.last().textContent()).includes('Project Notes'))
    if (locale === 'zh-CN' && width === 1440) {
      await select.selectOption(emptyBooks[0].id)
      await page.waitForFunction(() => document.querySelector('.dshm-entity-review-content')?.getAttribute('aria-busy') === 'false'
        && document.querySelectorAll('.dshm-entity-review-card').length === 0)
      const section = select.locator('xpath=ancestor::section[1]')
      const before = await section.boundingBox()
      let release
      const gate = new Promise(resolve => { release = resolve })
      await page.route('**/listEntityMergeReviews', async route => { await gate; await route.continue() })
      await select.selectOption(emptyBooks[1].id)
      await page.waitForFunction(() => document.querySelector('.dshm-entity-review-content')?.getAttribute('aria-busy') === 'true')
      const during = await section.boundingBox()
      assert.ok(Math.abs(before.height - during.height) <= 1, `empty library switches preserve the panel height (before=${before.height}, during=${during.height})`)
      release()
      await page.waitForFunction(() => document.querySelector('.dshm-entity-review-content')?.getAttribute('aria-busy') === 'false')
      await page.unroute('**/listEntityMergeReviews')
      await select.selectOption('all')
      await page.waitForFunction(() => document.querySelectorAll('.dshm-entity-review-card').length === 2)
    }
    await shot(page, `${locale}-${width}-reviews`)
    await page.goto(base + '#/settings/graph')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    await page.locator('.dshm-gs-topbar button').filter({ hasText: locale === 'zh-CN' ? /^管理$/ : /^Manage$/ }).click()
    const manager = page.locator('.dshm-gs-manager')
    await manager.locator('.dshm-gs-mgr-head > select').first().selectOption('all')
    await page.waitForFunction(() => document.querySelectorAll('.dshm-gs-mgr-row').length === 8)
    assert.equal(await manager.locator('.dshm-gs-mgr-library').count(), 8)
    assert.equal(await manager.locator('.dshm-gs-mgr-library').filter({ hasText: 'Story Workshop' }).count(), 5)
    assert.equal(await manager.locator('.dshm-gs-mgr-library').filter({ hasText: 'Project Notes' }).count(), 3)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await shot(page, `${locale}-${width}-manager`)
    const zh = locale === 'zh-CN'
    await page.locator('.dshm-gs-topbar button').filter({ hasText: zh ? /^待审管理$/ : /^Review$/ }).click()
    const actions = page.locator('.dshm-review-workspace')
    await actions.waitFor()
    assert.equal(await manager.isVisible(), false, 'review is a full page, separate from management')
    const pageTabs = page.locator('.dshm-gs-topbar > .dshm-gs-seg').first().getByRole('button')
    assert.deepEqual(await pageTabs.allTextContents(), zh ? ['关系图', '管理', '待审管理'] : ['Graph', 'Manage', 'Review'])
    await actions.locator('select[aria-label="' + (zh ? '处理记忆库' : 'Action library') + '"]').selectOption(books[0].id)
    await page.waitForFunction(() => document.querySelector('.dshm-gs-review-tabs')?.textContent.includes('1'))
    assert.equal(await page.locator('.dshm-gs-inspector .dshm-gs-actions').count(), 0)
    assert.equal(await actions.getByRole('tab').count(), 4)
    const entityTab = actions.getByRole('tab', { name: zh ? /名称确认/ : /Confirm Names/ })
    await entityTab.click()
    await actions.locator('.dshm-review-name').first().click()
    await actions.locator('.dshm-gs-review-evidence article').first().waitFor()
    assert.equal(await actions.getByText(zh ? '自动复核已启用' : 'Automatic review enabled', { exact: true }).count(), 1)
    const detail = actions.locator('.dshm-review-detail')
    await detail.getByRole('textbox', { name: zh ? '名称' : 'Name', exact: true }).waitFor()
    assert.equal(await detail.getByRole('button', { name: zh ? '保存草稿' : 'Save draft', exact: true }).isDisabled(), true)
    assert.equal(await detail.locator('.dshm-gs-review-evidence').evaluate(node => {
      const style = getComputedStyle(node)
      return style.borderTopStyle === 'solid' && parseFloat(style.borderTopWidth) >= 1 && style.borderRightStyle === 'solid'
    }), true)
    await shot(page, `${locale}-${width}-anchor-queue`)
    await actions.getByRole('tab', { name: zh ? /候选提名/ : /Suggestions/ }).click()
    await actions.locator('.dshm-review-row').first().waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await shot(page, `${locale}-${width}-suggestions`)
    await actions.getByRole('tab', { name: zh ? /合并核对/ : /Merge Review/ }).click()
    await actions.locator('.dshm-review-name').first().click()
    await actions.locator('.dshm-review-detail article').first().waitFor()
    await shot(page, `${locale}-${width}-merge-review`)
    await actions.getByRole('tab', { name: zh ? /处理记录/ : /History/ }).click()
    await actions.locator('.dshm-review-row').filter({ hasText: zh ? '待补证' : 'Awaiting evidence' }).first().waitFor()
    await shot(page, `${locale}-${width}-history`)
    if (zh && width === 1600) {
      const armedLabel = '确认执行？'
      const twice = async label => {
        await actions.getByRole('button', { name: label, exact: true }).and(actions.locator('button:enabled')).first().click()
        const written = page.waitForResponse(response => /\/(resolveAnchorReview|renameEntity|confirmEntities|createEntity|setEntityMergeRejection|mergeEntities)$/.test(response.url())
          && response.request().method() === 'POST')
        const refreshed = page.waitForResponse(response => response.url().endsWith('/getAnchorCandidates')
          && response.request().method() === 'POST' && !response.request().postDataJSON()?.payload?.evidenceFor)
        await actions.getByRole('button', { name: armedLabel, exact: true }).and(actions.locator('button:enabled')).first().click()
        const response = await written
        assert.equal(response.ok(), true, await response.text())
        await refreshed
        await actions.locator('button[title="刷新"]:enabled').waitFor()
      }
      await actions.locator('.dshm-review-name').first().click()
      await actions.getByRole('button', { name: '重新审核', exact: true }).first().waitFor()
      await twice('重新审核')
      await actions.getByRole('tab', { name: /名称确认/ }).click()
      await page.waitForFunction(() => document.querySelector('.dshm-gs-review-tabs [aria-selected=true]')?.textContent.endsWith('2'))
      await actions.locator('.dshm-review-row input[type=checkbox]').first().check()
      await twice('取消待审')
      await page.waitForFunction(() => document.querySelector('.dshm-gs-review-tabs [aria-selected=true]')?.textContent.endsWith('1'))
      await actions.locator('.dshm-review-name').first().click()
      await actions.getByRole('textbox', { name: '名称', exact: true }).fill('Harbor Lin Mian Edited')
      await actions.getByRole('button', { name: '保存草稿', exact: true }).click()
      await actions.locator('.dshm-review-row').filter({ hasText: 'Harbor Lin Mian Edited' }).waitFor()
      assert.equal(graph.listEntities({ libraryId: books[0].id }).items.find(row => row.name === 'Harbor Lin Mian Edited').status, 'provisional')
      await actions.locator('.dshm-review-row input[type=checkbox]').first().check()
      await actions.getByRole('combobox', { name: '统一类型', exact: true }).selectOption('thing')
      await twice('应用类型')
      assert.equal(graph.listEntities({ libraryId: books[0].id }).items.find(row => row.name === 'Harbor Lin Mian Edited').kind, 'thing')
      await actions.locator('.dshm-review-row input[type=checkbox]').first().check()
      await actions.getByRole('combobox', { name: '统一类型', exact: true }).selectOption('person')
      await twice('应用类型')
      await actions.locator('.dshm-review-row input[type=checkbox]').first().check()
      await twice('确认选中')
      await page.waitForFunction(() => document.querySelector('.dshm-gs-review-tabs [aria-selected=true]')?.textContent.endsWith('0'))
      await actions.getByRole('tab', { name: /候选提名/ }).click()
      await actions.locator('.dshm-review-name').filter({ hasText: /kitescope/i }).first().click()
      const countBeforeEdit = graph.listEntities({ libraryId: books[0].id }).total
      await actions.getByRole('textbox', { name: '名称', exact: true }).fill('KiteScope Prime')
      await actions.locator('.dshm-review-detail').getByRole('combobox', { name: '实体类型', exact: true }).selectOption('org')
      assert.equal(await actions.locator('.dshm-review-detail').getByRole('button', { name: '确认实体', exact: true }).isDisabled(), true,
        'unsaved edits cannot accidentally confirm the old content')
      await actions.getByRole('button', { name: '保存草稿', exact: true }).click()
      await actions.locator('.dshm-review-row').filter({ hasText: 'KiteScope Prime' }).waitFor()
      await actions.locator('.dshm-review-detail h3').filter({ hasText: 'KiteScope Prime' }).waitFor()
      assert.equal(await detail.getByRole('textbox', { name: '名称', exact: true }).inputValue(), 'KiteScope Prime')
      assert.equal(await detail.getByRole('button', { name: '保存草稿', exact: true }).isDisabled(), true)
      assert.equal(graph.listEntities({ libraryId: books[0].id }).total, countBeforeEdit, 'saving a draft never confirms it')
      await actions.locator('.dshm-review-row').filter({ hasText: 'KiteScope Prime' }).locator('input[type=checkbox]').check()
      await twice('确认选中')
      assert.ok(graph.listEntities({ libraryId: books[0].id }).items.some(row => row.name === 'KiteScope Prime' && row.kind === 'org' && row.status === 'confirmed'))
      await actions.getByRole('tab', { name: /合并核对/ }).click()
      await actions.locator('.dshm-review-row input[type=checkbox]').first().check()
      await twice('取消待审')
      await page.waitForFunction(() => document.querySelector('.dshm-gs-review-tabs [aria-selected=true]')?.textContent.endsWith('0'))
      await actions.getByRole('tab', { name: /处理记录/ }).click()
      await actions.locator('.dshm-review-name').filter({ hasText: /→/ }).first().click()
      await twice('恢复候选')
      assert.equal(graph.suggestEntityMerges({ libraryId: books[0].id }).items.length, 1)
      await actions.locator('select[aria-label="处理记忆库"]').selectOption(books[1].id)
      await actions.getByRole('tab', { name: /合并核对/ }).click()
      await actions.locator('.dshm-review-row input[type=checkbox]').first().check()
      await twice('合并选中')
      assert.equal(graph.listEntities({ libraryId: books[1].id }).total, 1)
      const bulk = ['Bulk Delta', 'Bulk Echo', 'Bulk Foxtrot'].map(name => graph.createEntity({ libraryId: books[1].id, name, kind: 'person' }))
      const bulkIndex = state.loadPrivateIndex(books[1].id)
      for (const [i, entity] of bulk.entries()) bulkIndex.entries['bulk-' + i] = {
        title: entity.name, content: entity.name + ' appears in this identity review fixture.', status: 'active', layer: 'long_term',
        visibility: 'shared', domain: 'general', links: [{ to: entity.id, kind: 'person' }],
      }
      state.savePrivateIndex(books[1].id, bulkIndex)
      await actions.getByRole('button', { name: '刷新', exact: true }).click()
      await actions.getByRole('tab', { name: /名称确认/ }).click()
      await actions.locator('.dshm-review-row').filter({ hasText: 'Bulk Foxtrot' }).waitFor()
      const selectBulk = async () => {
        for (const entity of bulk) await actions.locator('.dshm-review-row').filter({ hasText: entity.name }).locator('input[type=checkbox]').check()
      }
      await selectBulk()
      await twice('取消待审')
      assert.ok(generateAnchorCandidates({ libraryId: books[1].id }).entities.provisional.filter(row => bulk.some(entity => entity.id === row.id))
        .every(row => row.reviewResult === 'dismiss'))
      await actions.getByRole('tab', { name: /处理记录/ }).click()
      await selectBulk()
      await twice('重新审核')
      await actions.getByRole('tab', { name: /名称确认/ }).click()
      await selectBulk()
      await actions.getByRole('combobox', { name: '统一类型', exact: true }).selectOption('thing')
      await twice('应用类型')
      assert.ok(graph.listEntities({ libraryId: books[1].id }).items.filter(row => bulk.some(entity => entity.id === row.id)).every(row => row.kind === 'thing'))
      await selectBulk()
      await actions.getByRole('combobox', { name: '保留的主节点', exact: true }).selectOption(bulk[2].id)
      await twice('合并选中')
      const bulkTarget = graph.listEntities({ libraryId: books[1].id, entityId: bulk[2].id }).items[0]
      assert.ok(bulkTarget.aliases.includes(bulk[0].name) && bulkTarget.aliases.includes(bulk[1].name))
      assert.equal(graph.listEntities({ libraryId: books[1].id }).total, 2)
      const afterBulk = state.loadPrivateIndex(books[1].id)
      for (let i = 0; i < bulk.length; i++) {
        assert.equal(afterBulk.entries['bulk-' + i].content, bulkIndex.entries['bulk-' + i].content)
        assert.ok(afterBulk.entries['bulk-' + i].links.some(link => link.to === bulk[2].id && link.kind === 'relation'))
      }
      await page.reload()
      await page.locator('#boot').waitFor({ state: 'hidden' })
      assert.equal(graph.suggestEntityMerges({ libraryId: books[1].id }).total, 0)
      assert.equal(graph.listEntities({ libraryId: books[1].id, entityId: bulk[2].id }).items[0].aliases.length, 2)
      smokeActions.push('restore-name', 'batch-cancel', 'edit-provisional', 'correct-type', 'batch-confirm', 'save-draft-without-confirming', 'create-candidate', 'exclude-pair', 'restore-pair', 'batch-merge',
        'cancel-three', 'restore-three', 'correct-three-types', 'merge-three-with-chosen-master', 'preserve-memory-text-and-remap-links', 'reload-persistence')
    }
    report.scenarios.push({ locale, width, layout, reviewOwnership: true, autoPendingCollapsed: true, aggregateManagement: true })
    await context.close()
  }
  const filterBooks = ['Filter Library A', 'Filter Library B'].map(name => state.createLibrary({ name, cwd: path.join(home, name) }))
  for (const book of filterBooks) allowedBookIds.add(book.id)
  for (const [bookIndex, book] of filterBooks.entries()) {
    const entries = Object.fromEntries(Array.from({ length: 130 }, (_, i) => ['mem-filter-' + i, {
      title: 'Ordinary memory ' + i, content: 'Synthetic management pagination fixture.', status: 'active', visibility: 'shared', layer: 'long_term',
    }]))
    for (let i = 0; i < (bookIndex ? 15 : 75); i++) {
      const entity = graph.createEntity({ libraryId: book.id, name: 'Filter Person ' + bookIndex + '-' + i, kind: 'person', status: i % 2 ? 'provisional' : 'confirmed' })
      entries['mem-filter-' + i].links = [{ to: entity.id, kind: 'person' }]
    }
    state.savePrivateIndex(book.id, { entries })
  }
  const filterContext = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  const filterPage = await filterContext.newPage()
  const filterRequests = []
  filterPage.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/getGraph')) filterRequests.push(request.postDataJSON().payload)
  })
  filterPage.on('pageerror', error => report.pageErrors.push(String(error)))
  await filterPage.goto(base + '#/settings/graph')
  await filterPage.locator('#boot').waitFor({ state: 'hidden' })
  await filterPage.locator('.dshm-gs-topbar button').filter({ hasText: /^管理$/ }).click()
  const filterManager = filterPage.locator('.dshm-gs-manager')
  assert.equal(await filterPage.locator('.dshm-gs-topbar select').count(), 0, 'management has no duplicate canvas library picker')
  assert.equal(await filterPage.getByRole('button', { name: '总览', exact: true }).count(), 0)
  await filterManager.getByRole('combobox', { name: '管理目标库', exact: true }).selectOption(filterBooks[0].id)
  await filterPage.waitForFunction(() => document.querySelectorAll('.dshm-gs-mgr-row').length === 60)
  const personReadStart = filterRequests.length
  await filterManager.getByRole('combobox', { name: '全部类型', exact: true }).selectOption('person')
  const waitForTotal = total => filterPage.waitForFunction(n => document.querySelector('.dshm-gs-status .dshm-gs-count')?.textContent.includes(`筛选共 ${n} ·`), total)
  await waitForTotal(75)
  assert.equal(await filterManager.locator('.dshm-gs-mgr-row').count(), 60)
  assert.ok((await filterManager.locator('.dshm-gs-mgr-row').allTextContents()).every(text => text.includes('Filter Person')))
  assert.equal(filterRequests.length - personReadStart, 1, 'single-library filtering uses one bounded request')
  assert.equal(filterRequests.at(-1).management, true)
  assert.equal(filterRequests.at(-1).limit, 60)
  await filterManager.getByRole('button', { name: '下一页', exact: true }).click()
  await filterPage.waitForFunction(() => document.querySelectorAll('.dshm-gs-mgr-row').length === 15)
  await filterManager.getByRole('combobox', { name: '全部状态', exact: true }).selectOption('confirmed')
  await filterPage.waitForFunction(() => document.querySelectorAll('.dshm-gs-mgr-row').length === 38)
  assert.equal(await filterManager.getByRole('button', { name: '上一页', exact: true }).isDisabled(), true)
  await shot(filterPage, 'manager-filter-single-library')
  await filterManager.getByRole('combobox', { name: '管理目标库', exact: true }).selectOption('all')
  await waitForTotal(47)
  assert.equal(await filterManager.locator('.dshm-gs-mgr-row').count(), 47)
  await shot(filterPage, 'manager-filter-all-libraries')
  const searchStart = filterRequests.length
  await filterPage.getByRole('searchbox', { name: '搜索节点 / 证据…', exact: true }).fill('Filter Person')
  await waitForTotal(46)
  assert.equal(await filterManager.locator('.dshm-gs-mgr-row').count(), 46)
  assert.ok(filterRequests.slice(searchStart).every(args => args.management === true && args.limit <= 60), 'management search never loads the hidden canvas')
  await filterContext.close()
  smokeActions.push('manager-filter-before-paging', 'manager-status-resets-page', 'manager-filter-all-libraries', 'single-library-selector', 'remove-footer-overview')
  assert.deepEqual(report.pageErrors, [])
  report.smokeActions = smokeActions
  report.ok = true
} catch (error) {
  report.ok = false
  report.error = String(error?.stack || error)
  process.exitCode = 1
} finally {
  fs.writeFileSync(path.join(output, 'memory-review-browser-report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report))
  await browser?.close()
  if (server) await new Promise(resolve => server.close(resolve))
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
}
