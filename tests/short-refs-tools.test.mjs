import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memu-short-tools-'))
process.env.DSH_MEMU_HOME = process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const { registerTools } = await import('../lib/tools.js')
const { resolveShortMemoryRef } = await import('../lib/short-refs.js')
const tools = new Map()
const dispose = registerTools({ tools: { register(tool) {
  tools.set(tool.name, tool)
  return () => tools.delete(tool.name)
} } }, { compact: true })
// Exercise the legacy opt-in path, where turning off cross-library retrieval
// really removes access to same-domain libraries as well.
state.updateSettings({ memoryBackend: 'agent', domainIsolation: false, crossLibraryRecall: false })
test.after(() => {
  dispose()
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
})

function chat(id, rows = {}) {
  const header = { id, cwd: path.join(home, id), agentPreset: 'coding' }
  const { libraryId } = state.ensureSession(id, header)
  state.setSessionBinding(id, { domainOverride: 'coding' })
  state.updatePrivateIndex(libraryId, index => {
    for (const [name, content] of Object.entries(rows)) {
      index.entries[name] = { title: content.slice(0, 8), content, domain: 'coding', status: 'active', layer: 'long_term',
        source: 'user_said', createdAt: '2026-11-20T12:00:00.000Z' }
    }
  })
  const call = name => args => tools.get(`memu_${name}`).execute(args, { agent: { session: { header } } })
  return { id, libraryId, rows: () => state.readPrivateIndex(libraryId).entries,
    recall: call('private_recall'), update: call('private_update'), remember: call('private_remember'), global: call('global_recall') }
}

test('legacy exact reads, list, pagination and revision checks use a single session number', async () => {
  const id = 'mem-mx5k3mod-efa7f4'
  const a = chat('pages', { [id]: '码头⛵晚风与灯塔' })
  const first = await a.recall({ query: id + '.md', limitChars: 3 })
  assert.match(first, /\[M1\]/)
  assert.match(first, /body:\n码头⛵\nnext: memu_private_recall query="M1" view="full" offset=3/)
  assert.doesNotMatch(first, /mem-mx5k3mod|libraryId=/)
  const revision = first.match(/^revision=([a-f0-9]{64})$/m)[1]
  const next = await a.recall({ query: '[M1]', revision, offset: 3 })
  assert.match(next, /body:\n晚风与灯塔$/)
  assert.match(await a.recall({ action: 'list' }), /\[M1\]/)
  assert.match(await a.recall({ query: '码头' }), /\[M1\]/)
  assert.match(await a.recall({ query: 'M1', offset: 3 }), /REVISION_REQUIRED/)
  state.updatePrivateIndex(a.libraryId, index => { index.entries[id].content = '计划已改变' })
  assert.match(await a.recall({ query: 'M1', revision, offset: 3 }), /MEMORY_CHANGED/)
  assert.match(await a.recall({ query: id }), /\[M1\][\s\S]*计划已改变/)
})

test('same-id libraries stay distinct and a foreign number cannot update or archive a local namesake', async () => {
  const id = 'mem-twin'
  const a = chat('home', { [id]: '云杉项目本地合同' })
  const b = chat('away', { [id]: '云杉项目外地报价' })
  state.updateSettings({ crossLibraryRecall: true })
  try {
    assert.match(await a.recall({ query: id }), /\[M1\] 云杉项目本地合同/)
    assert.match(await a.recall({ query: id, libraryId: b.libraryId }), /\[M2\] 云杉项目外地报价[\s\S]*跨库只读/)
    assert.match(await a.recall({ query: 'M2' }), /body:\n云杉项目外地报价/)
    assert.match(await a.recall({ query: 'M2', libraryId: a.libraryId }), /MEMORY_LIBRARY_FORBIDDEN/)
    assert.match(await a.update({ id: '[M2]', title: '串库错误' }), /MEMORY_LIBRARY_FORBIDDEN/)
    assert.match(await a.update({ action: 'archive', id: 'M2' }), /MEMORY_LIBRARY_FORBIDDEN/)
    assert.match(await a.update({ action: 'archive', ids: ['M2', 'M999'] }), /已归档 0 条[\s\S]*未处理 2 条/)
    assert.equal(a.rows()[id].title, '云杉项目本地合同')
    assert.equal(a.rows()[id].status, 'active')
    assert.equal(b.rows()[id].title, '云杉项目外地报价')
    assert.equal(b.rows()[id].status, 'active')
    assert.match(await b.recall({ query: 'M1' }), /MEMORY_NOT_FOUND/)
  } finally { state.updateSettings({ crossLibraryRecall: false }) }
  assert.match(await a.recall({ query: 'M2' }), /MEMORY_LIBRARY_FORBIDDEN/)
  assert.match(await a.recall({ query: 'M1' }), /body:\n云杉项目本地合同/)
  state.setSessionBinding(a.id, { memoryContext: { characterId: 'another' } })
  assert.match(await a.recall({ query: 'M1' }), /MEMORY_NOT_FOUND/)
  assert.match(await a.update({ action: 'archive', id: 'M1' }), /MEMORY_NOT_FOUND/)
  assert.equal(a.rows()[id].status, 'active')
})

test('single and batched write receipts can be used directly by compact update and archive actions', async () => {
  const a = chat('write')
  const one = await a.remember({ title: '码头日落拍摄安排', content: '周六去码头拍日落，带上三脚架。' })
  assert.match(one, /已写入私有记忆[：:]\s*\[?M1\b/)
  const batch = await a.remember({ items: [
    { title: '烤箱温度设置', content: '黄油饼干烘焙时把烤箱预热到一百八十度。' },
    { title: '日常通勤方式', content: '上班先坐地铁三号线，再步行五分钟到公司。' },
  ] })
  assert.match(batch, /新增 2[\s\S]*\bM2\b[\s\S]*\bM3\b/)
  assert.doesNotMatch(one + batch, /mem-[a-z0-9]+-/)
  const real = number => resolveShortMemoryRef(a.id, number, 'private').id
  const id = real('M1')
  assert.match(id, /^mem-/)
  const updated = await a.update({ id: '[M1]', title: '海港黄昏拍摄计划' })
  assert.match(updated, /已更新 \[?M1\b/)
  assert.equal(a.rows()[id].title, '海港黄昏拍摄计划')
  assert.match(await a.recall({ query: id }), /\[M1\] 海港黄昏拍摄计划/)
  assert.match(await a.update({ action: 'archive', ids: ['[M2]', 'M3', 'M999'] }), /已归档 2 条[\s\S]*未处理 1 条[\s\S]*M999/)
  assert.equal(a.rows()[real('M2')].status, 'archived')
  assert.equal(a.rows()[real('M3')].status, 'archived')
  assert.equal(a.rows()[id].status, 'active')
})

test('deletion before or during a queued write never resolves a short reference as a prefix', async () => {
  const a = chat('removed', { 'mem-old': '原本应该修改的记忆', 'mem-older': '独立存在的另一条记忆' })
  assert.match(await a.recall({ query: 'mem-old' }), /\[M1\]/)
  const queued = a.update({ id: 'M1', title: '不该写进去的标题' })
  state.updatePrivateIndex(a.libraryId, index => { delete index.entries['mem-old'] })
  const receipt = await queued
  assert.equal(a.rows()['mem-older'].title, '独立存在的另一条', receipt)
  assert.match(receipt, /error/)
  assert.match(await a.recall({ query: 'M1' }), /MEMORY_NOT_FOUND/)
  assert.match(await a.update({ action: 'archive', id: 'M1' }), /MEMORY_NOT_FOUND/)
  assert.match(await a.update({ action: 'archive', ids: ['M1'] }), /已归档 0 条[\s\S]*未处理 1 条/)
  assert.equal(a.rows()['mem-older'].status, 'active')
  assert.match(await a.recall({ query: 'mem-older' }), /\[M2\]/)
})

test('a queued supersession cannot retire a different memory after its target is deleted', async () => {
  const a = chat('replace', { 'mem-doc': '待替代的旧版文档', 'mem-docs': '独立保留的说明书' })
  assert.match(await a.recall({ query: 'mem-doc' }), /\[M1\]/)
  const queued = a.remember({ title: '发布说明修订版', content: '此次更新的发布时间改为周四上午。', supersedes: '[M1]' })
  state.updatePrivateIndex(a.libraryId, index => { delete index.entries['mem-doc'] })
  const receipt = await queued
  assert.match(receipt, /error/)
  assert.deepEqual(Object.keys(a.rows()), ['mem-docs'])
  assert.equal(a.rows()['mem-docs'].status, 'active')
})

test('global numbers cannot target a private tool and respect global visibility changes', async () => {
  const a = chat('global', { 'mem-point': '本库资料' })
  state.saveGlobalIndex({ version: 1, entries: { 'gmem-point': {
    status: 'active', domain: 'coding', title: '可读全局资料', content: '全局内容', source: 'tool',
  } } })
  assert.match(await a.global({ query: 'gmem-point' }), /\[M1\] 可读全局资料/)
  assert.match(await a.global({ query: '[M1]' }), /body:\n全局内容/)
  assert.match(await a.recall({ query: 'M1' }), /MEMORY_NOT_FOUND/)
  assert.match(await a.update({ id: 'M1', action: 'archive' }), /MEMORY_NOT_FOUND/)
  assert.match(await a.recall({ query: 'mem-point' }), /\[M2\]/)
  assert.match(await a.global({ query: 'M2' }), /MEMORY_NOT_FOUND/)
  state.updateGlobalIndex(index => { index.entries['gmem-point'].visibility = 'secret' })
  assert.match(await a.global({ query: 'M1' }), /MEMORY_NOT_READABLE/)
})
